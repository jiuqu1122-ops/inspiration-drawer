// @ts-expect-error Node-only Vitest fixture; the application tsconfig has DOM types, not Node types.
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
// @ts-expect-error Node-only Vitest fixture.
import { tmpdir } from 'node:os';
// @ts-expect-error Node-only Vitest fixture.
import { join } from 'node:path';
// @ts-expect-error Node-only Vitest fixture.
import { execFile } from 'node:child_process';
import { invoke } from '@tauri-apps/api/core';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DESIGN_MEMORY_SETTINGS } from '../../designMemory/types';
import { visibleTraceCalls } from '../components/ChatToolCallList';
import { MAX_PLUGIN_DRAFT_REPAIRS, PLUGIN_DRAFT_REPAIR } from '../tools/chatPluginDraft';
import { getGeneratedFilesFromToolCall, type ChatConversation, type ChatMessage, type ChatSummary, type ChatToolCall, type PendingChatAttachment } from '../model/chatTypes';
import { listChatMessages } from '../storage/chatStorage';
import { ChatCloudVideoFailed } from '../tools/chatLocalVideo';
import { createInspirationChatToolExecutor } from '../tools/inspirationChatToolExecutor';
import { searchChatWeb } from '../tools/chatWebSearch';
import * as workspaceTools from '../tools/dshWorkspaceTools';
import { enableDshCanvasPlugin } from '../tools/dshCanvasPlugins';
import type { ChatProviderResult, ChatProviderToolCall } from './chatStream';
import type { DshTurnRequest } from './dshTurnClient';
import { sendDesktopPluginMessage } from './desktopPluginChat';
import { useChatRuntime } from './useChatRuntime';
import { reviewChatApproval } from './chatHarnessApproval';
import { defaultWorkspacePreferences, saveWorkspacePreferences } from './chatWorkspace';
import { DRAWER_PLUGIN_ADAPTATION_REQUEST } from '../tools/chatDrawerAdaptation';
import { drawerThemeCovers, drawerThemeVariables, parseDrawerTheme, setDrawerVisualStyle, syncWorkbenchPluginThemes } from '../../drawer/drawerVisualStyle';

// No mocks of React, the hook, the DSH client, the registry, approval, router or product executor.
// The native boundary owns the fake model, ledger, SQLite, search responses and TXT writer. No network or real wallet.
const ipc = vi.hoisted(() => vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>());
vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: ipc, isTauri: () => true,
  Channel: class { onmessage = (_frame: unknown) => {}; },
}));
const streamListeners = new Set<(event: { payload: unknown }) => void>();
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
    if (name === 'agent-openai-stream') streamListeners.add(listener);
    return () => streamListeners.delete(listener);
  },
}));
function emitStream(requestId: string, event: Record<string, unknown>) {
  for (const listener of streamListeners) listener({ payload: { requestId, ...event } });
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
type Turn = { conversationId: string; request: DshTurnRequest; events: { onmessage: (frame: unknown) => void }; native: ReturnType<typeof deferred<ChatProviderResult>> };
const scope = (t: Turn) => ({ conversationId: t.conversationId, requestId: t.request.requestId });
const providerId = (t: Turn, round: number) => round === 1 ? t.request.requestId : `${t.request.requestId}.dsh-r${round}`;
const call = (id: string, name: string, args: Record<string, unknown>): ChatProviderToolCall => ({ id, name, arguments: JSON.stringify(args) });
function roundFrame(t: Turn, round: number, toolCalls: ChatProviderToolCall[], content = '') {
  const result: ChatProviderResult = { requestId: providerId(t, round), content, toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop' };
  t.events.onmessage({ type: 'round', ...scope(t), round, result });
  return result;
}
function toolRound(t: Turn, round: number, tool: ChatProviderToolCall) {
  roundFrame(t, round, [tool]);
  t.events.onmessage({ type: 'tool', ...scope(t), round, callId: tool.id, name: tool.name, arguments: tool.arguments });
}
function finish(t: Turn, round: number, answer: string) { t.native.resolve(roundFrame(t, round, [], answer)); }
const argsFor = (cmd: string) => ipc.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args!);
const ackIds = () => argsFor('agent_ack_wallet_task').map(args => args.requestId).filter(id => !String(id).startsWith('chat-intent-'));
const legacy = () => ipc.mock.calls.map(([name]) => name).filter(name => ['desktop_harness_chat', 'agent_openai_chat'].includes(name));
const turns: Turn[] = [], unexpected: string[] = [];
const conversations = new Map<string, ChatConversation>(), messages = new Map<string, ChatMessage>(), toolRows = new Map<string, ChatToolCall>();
const persisted = (id: string) => [...messages.values()].filter(m => m.conversationId === id && m.role === 'assistant');
const txt = (name: string, content: string) => ({ fileName: name, content, format: 'txt' });
let directory: string, root: Root | undefined, hook: ReturnType<typeof useChatRuntime>;
let replyGate: ReturnType<typeof deferred<void>> | undefined;
let summaryGate: ReturnType<typeof deferred<void>> | undefined;
let canvasTarget: string | undefined, workspacePath: string | null;
let mcpNames: string[];
let workspaceSandboxUnavailable: boolean;
let nativePermission: 'read_only' | 'workspace' | 'full';
let webSearchAvailable: boolean;
const confirmFullPermission = vi.fn<(reason: string) => Promise<boolean>>();
let renderRuntime: (profile?: 'chat' | 'canvas') => Promise<void>;
const searchResponses: Array<Error | { results: Record<string, string>[] }> = [];
const summaries = new Map<string, ChatSummary>();
let storageGate: { matches: (message: ChatMessage) => boolean; entered: boolean; wait: ReturnType<typeof deferred<void>> } | undefined;
const fileNames = (): Promise<string[]> => readdir(directory);
const registryQuery = "Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion'";
const scraper = 'dsh_plugin__0123456789abcdef_scrape_webpage';
const otherPluginTool = 'dsh_plugin__1111111111111111_read_page';
const fixturePlugins = [
  { name: scraper, bundle: 'dsh-scrape-webpage', originalName: 'scrape_webpage' },
  { name: otherPluginTool, bundle: 'other-plugin', originalName: 'read_page' },
].map(row => ({ ...row, description: row.bundle, offer: row.name,
  parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false } }));
let pluginTestEnabled: boolean;
let projectHooksEnabled: boolean;
const projectHookTool = 'dsh_plugin__2222222222222222_project_check';
const preparedPlugins = new Map<string, { name: string; approved: boolean }>();
const forbiddenEffect = vi.fn(async () => { throw new Error('Unexpected product side effect'); });
const generateImage = vi.fn(async (): Promise<unknown> => forbiddenEffect());
const insertImage = vi.fn(async (): Promise<string | undefined> => undefined);
const workflow = { id: 'local-fixture', label: 'Cutover fixture', hint: '' };
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kfxkAAAAASUVORK5CYII=';
const renderedPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC';
const formaModelId = 'forma-fixture';
const formaSource = 'flange = box(4, 2, 0.4) | cut(cyl(0.5, 1))';
let previewAvailable = true, withRhinoBridge = false;
const prepareRhino = vi.fn(async () => { throw new Error('Fixture Rhino document unavailable'); });
const execute = vi.fn(createInspirationChatToolExecutor({
  listWorkflowDescriptors: () => [workflow], createFile: request => invoke('chat_create_file', { request }),
  executeExistingTool: forbiddenEffect, generateMedia: generateImage,
  searchWeb: searchChatWeb,
  psdImages: { read: forbiddenEffect, cacheImage: forbiddenEffect },
}));

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'drawer-dsh-cutover-'));
  turns.length = unexpected.length = 0; conversations.clear(); messages.clear(); toolRows.clear();
  summaries.clear(); root = undefined; summaryGate = undefined; replyGate = undefined; storageGate = undefined;
  canvasTarget = undefined; workspacePath = null;
  nativePermission = 'workspace'; mcpNames = [];
  previewAvailable = true; withRhinoBridge = false; prepareRhino.mockClear();
  const modelSources = new Map<string, string[]>();
  webSearchAvailable = true;
  workspaceSandboxUnavailable = false; confirmFullPermission.mockReset().mockResolvedValue(false);
  pluginTestEnabled = false; projectHooksEnabled = false; preparedPlugins.clear();
  searchResponses.length = 0;
  execute.mockClear(); forbiddenEffect.mockClear(); generateImage.mockClear(); insertImage.mockClear();
  workflow.hint = `receipt-${crypto.randomUUID()}`;
  ipc.mockReset().mockImplementation(async (cmd, args = {}) => {
    switch (cmd) {
      case 'chat_forma_model': {
        const session = String(args.conversationId);
        const scripts = modelSources.get(session) ?? [];
        if (args.operation === 'build') {
          if (args.modelId !== undefined && (args.modelId !== formaModelId || args.expectedRevision !== scripts.length)) throw new Error('模型版本已更改');
          scripts.push(String(args.code)); modelSources.set(session, scripts);
        } else if (args.modelId !== formaModelId || !scripts.length) throw new Error('当前对话没有这个模型');
        const revision = args.operation === 'read' ? Number(args.expectedRevision ?? scripts.length) : scripts.length;
        const base = 'C:/fixture/forma/rev-' + revision;
        return { modelId: formaModelId, revision, title: '法兰', code: scripts[revision - 1], modelPath: base + '/scene.glb',
          previewPath: base + '/preview.png', sourcePath: base + '/scene.forma' };
      }
      case 'read_local_image_data_url': {
        expect(args.path).toMatch(/^C:\/fixture\/forma\/rev-\d+\/preview\.png$/);
        if (!previewAvailable) throw new Error('fixture preview unavailable');
        return renderedPng;
      }
      case 'desktop_dsh_turn': {
        const t: Turn = { ...args as Pick<Turn, 'conversationId' | 'request' | 'events'>, native: deferred<ChatProviderResult>() };
        if (t.request.requestId.startsWith('chat-intent-')) {
          expect(t.request.tools).toEqual([]);
          queueMicrotask(() => finish(t, 1, 'specialized'));
          return t.native.promise;
        }
        turns.push(t);
        return t.native.promise;
      }
      case 'desktop_dsh_tool_result': return replyGate?.promise;
      case 'desktop_dsh_cancel': case 'desktop_dsh_steer': case 'agent_ack_wallet_task': return;
      case 'desktop_harness_chat': case 'agent_openai_chat': throw new Error(`Legacy model path: ${cmd}`);
      case 'chat_upsert_conversation': {
        const row = structuredClone(args.conversation as ChatConversation); conversations.set(row.id, row); return row;
      }
      case 'chat_list_conversations': return [...conversations.values()];
      case 'chat_conversation_count': return conversations.size;
      case 'chat_upsert_message': {
        const row = structuredClone(args.message as ChatMessage);
        if (storageGate?.matches(row)) { storageGate.entered = true; await storageGate.wait.promise; }
        if (args.replaceAssistant) {
          expect(messages.get(row.id)).toMatchObject({ role: 'assistant' });
          expect(row.status).toBe('streaming');
          for (const [id, tool] of toolRows) if (tool.messageId === row.id) toolRows.delete(id);
        }
        messages.set(row.id, row); return row;
      }
      case 'chat_list_messages': return { messages: [...messages.values()].filter(m => m.conversationId === (args.options as { conversationId: string }).conversationId).map(m => structuredClone(m)), hasMore: false };
      case 'chat_upsert_tool_call': { const c = structuredClone(args.call as ChatToolCall); toolRows.set(c.id, c); return c; }
      case 'chat_upsert_attachment': return args.attachment;
      case 'chat_get_summary': return summaries.get(String(args.conversationId)) ?? null;
      case 'chat_upsert_summary': {
        const row = structuredClone(args.summary as ChatSummary);
        await summaryGate?.promise;
        summaries.set(row.conversationId, row);
        return row;
      }
      case 'desktop_harness_project': return workspacePath;
      case 'desktop_harness_project_available': return Boolean(workspacePath);
      case 'desktop_harness_computer_available': return false;
      case 'desktop_harness_system_available': return true;
      case 'desktop_harness_permission':
        if (args.permission === 'full') nativePermission = 'full';
        return args.permission ?? nativePermission;
      case 'desktop_harness_local_video': {
        expect(args).toMatchObject({ operation: 'publish', path: 'launch.mp4', startedAt: expect.any(Number) });
        return { source: 'local-render', media: [{ path: 'C:/fixture/launch.mp4', type: 'video', name: 'launch.mp4' }] };
      }
      case 'desktop_harness_local_tool': {
        const input = args.args as { operation: string; command?: string; path?: string; content?: string; version?: string };
        if (args.tool === 'local_computer' && input.operation === 'run_command' && input.command === registryQuery) return { exitCode: 0, stdout: 'fixture' };
        if (workspaceSandboxUnavailable && args.tool === 'local_project' && input.operation === 'run') {
          throw new Error('DSH 没能启用 Windows 沙盒，命令未执行。');
        }
        if (args.tool === 'local_project' && input.command === 'Get-Content package.json' && nativePermission === 'full') return { exitCode: 0, stdout: '{}' };
        if (args.tool === 'local_project' && input.command === 'node render.mjs') return { exitCode: 0, stdout: 'launch.mp4' };
        if (!projectHooksEnabled || args.tool !== 'local_project') throw new Error('Unexpected fixture project command');
        if (input.operation === 'read' && input.path === 'value.txt') return { path: 'value.txt', content: await readFile(join(directory, 'value.txt'), 'utf8'), version: 'v1' };
        if (input.operation === 'write' && input.path === 'value.txt' && input.version === 'v1') {
          await writeFile(join(directory, 'value.txt'), input.content!);
          return { path: 'value.txt', operation: 'replaced', version: 'v2' };
        }
        expect(input.command).toBe('node check.mjs');
        return new Promise(resolve => execFile('node', ['check.mjs'], { cwd: directory }, (error: { code?: number } | null, stdout: string, stderr: string) => {
          resolve({ exitCode: error?.code ?? 0, stdout, stderr, timedOut: false });
        }));
      }
      case 'desktop_harness_capability': {
        const { operation: op, planning, goal } = args.request as { operation: string; planning?: boolean; goal?: string };
        if (op === 'planning_workspace_sync') return { planning, goal };
        if (['planning_todo_schema', 'interaction_schema'].includes(op)) return null;
        if (op === 'mcp_tools' || op === 'mcp_catalog_tools') {
          return mcpNames.map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }));
        }
        if (op === 'mcp_call') {
          expect(args.request).toMatchObject({ name: 'mcp__blender__get_scene_info', args: {} });
          return { objectCount: 3 };
        }
        if (op === 'github_public_files') return { files: [{ path: 'README.md', status: 200,
          url: 'https://raw.githubusercontent.com/example/project/HEAD/README.md', content: 'Verified source' }] };
        if (op === 'automation_save') return { id: 'saved-fixture', status: 'enabled', nextAt: '2026-12-01T01:00:00.000Z' };
        if (op === 'plugin_list') return { plugins: [{ entryId: 'holo-host', enabled: true, fiberPhase: 'active' }], bundles: [
          { name: 'dsh-theme-holo', version: '1.0.10', installed: true, enabled: true, rows: [{ entryId: 'holo-host' }], path: 'C:/private/theme' },
          { name: 'disabled-plugin', version: '2.0.0', installed: true, enabled: false, rows: [] },
          { name: 'marketplace-only', installed: false, enabled: false, rows: [] },
        ] };
        if (op === 'plugin_tools') return projectHooksEnabled ? [{ name: projectHookTool, bundle: 'project-check-fixture', originalName: 'project_check',
          description: 'Checks project diagnostics', offer: 'hook', parameters: { type: 'object' }, drawerCallback: { observe: true, review: true, enabled: true } }]
          : pluginTestEnabled ? fixturePlugins : [];
        if (projectHooksEnabled && op === 'plugin_project_event') {
          const { phase, receipts, workspace, requestId } = args.request as { phase: string; workspace: string; requestId: string; receipts: { exitCode: number; stdout: string }[] };
          const last = receipts[receipts.length - 1];
          expect(workspace).toBe(directory);
          expect(requestId).toBe(turns[0].request.requestId);
          expect(args.conversationId).toBe(turns[0].conversationId);
          expect(last.stdout).toContain(last.exitCode === 0 ? 'check passed' : 'expected 42');
          return [{ plugin: 'project-check-fixture', status: 'checked', feedback: last.exitCode ? 'Fix value.txt and run the test again' : '复测通过',
            ...(phase === 'review' && last.exitCode !== 0 && { needsReview: true }) }];
        }
        if (pluginTestEnabled && ['plugin_prepare', 'plugin_decide', 'plugin_call'].includes(op)) {
          const { name, callId, args: input, outcome, approvalToken } = args.request as {
            name: string; callId: string; args: { url: string }; outcome?: string; approvalToken?: string;
          };
          const tool = fixturePlugins.find(tool => tool.name === name)!;
          if (op === 'plugin_prepare') {
            expect(preparedPlugins.has(callId)).toBe(false);
            preparedPlugins.set(callId, { name, approved: false });
            return { prepared: true, bundle: tool.bundle, tool: tool.originalName };
          }
          const prepared = preparedPlugins.get(callId)!;
          expect(prepared?.name).toBe(name);
          if (op === 'plugin_decide') {
            expect(approvalToken).toBe(`receipt-${callId}`);
            expect(outcome).toBe('allowed-once');
            prepared.approved = true;
            return { recorded: true };
          }
          expect(prepared.approved).toBe(true);
          preparedPlugins.delete(callId);
          if (input.url.endsWith('.tgz')) throw new Error('读取公开网页失败：不支持的网页内容类型（HTTP 200）');
          return { text: '网页正文' };
        }
        if (op === 'plugin_draft_workspace') return 'C:/fixture';
        if (op === 'plugin_draft_prepare') {
          const { draft } = args.request as { draft: { panel?: { source: string } } };
          return draft.panel?.source.includes('@') ? { prepared: false, repair: {
            section: 'panel', line: 2, message: 'Invalid or unexpected token',
          } } : { prepared: true };
        }
        if (op === 'approval_review') {
          const { callId, messageId, allowOnce } = args.request as { callId: string; messageId: string; allowOnce: boolean };
          return { callId, messageId, conversationId: args.conversationId, outcome: allowOnce ? 'allowed-once' : 'rejected',
            ...(pluginTestEnabled ? { approvalToken: `receipt-${callId}` } : {}) };
        }
        if (op === 'plugin_draft_create') {
          const { draft } = args.request as { draft: { name: string; panel: { title: string; source: string } } };
          expect(draft.panel.source).not.toContain('@');
          const name = draft.name + '-0.1.0.tgz';
          const path = 'C:/fixture/dsh-plugins/0123456789abcdef0123/' + name;
          return { saved: true, name: draft.name, version: '0.1.0', panelTitle: draft.panel.title, installSpec: 'file:' + path,
            files: [{ id: 'plugin-draft-0123456789abcdef0123', name, format: 'tgz', path }] };
        }
        if (op === 'project_skill_catalog') return { tool: null, skills: [], userSkills: [], complete: true, projectRevision: 'fixture-project' };
        if (op === 'plugin_image_recipe_read') {
          const { ref } = args.request as { ref: string };
          if (ref === 'builtin:kid-crayon-redraw') return { ref, title: { zh: '小朋友画的' },
            prompt: 'Make the uploaded picture look as if it was drawn by a {{age}} child.',
            slots: [{ name: 'age', label: { zh: '小朋友几岁' }, default: 'five-year-old' }],
            inputs: [{ label: { zh: '照片或插画', en: 'A photo or illustration' } }], params: { size: 'auto' } };
          if (ref === 'builtin:loose-watercolor-wash') return { ref, title: { zh: '写意水彩' },
            prompt: 'Watercolor wash of {{subject}}.', slots: [{ name: 'subject', label: { zh: '画什么' }, default: 'a red fox curled up asleep' }],
            inputs: [], params: {} };
          if (ref !== 'builtin:striped-hanzi-poster') throw new Error('图片插件找不到这个玩法');
          return { ref, title: { zh: '线条汉字海报' }, prompt: 'Off-white with cool blue stripes. Text: {{phrase}}. Date: {{date}}.',
            slots: [{ name: 'phrase', label: { zh: '四个字的祝福或短语' }, default: '万事胜意' },
              { name: 'date', label: { zh: '右上角日期' }, default: '2027.01.01 星期五' }],
            inputs: [], params: { size: '1024x1536' } };
        }
        if (op === 'product_office_catalog' && workspacePath) return {
          projectRevision: 'workspace-revision', tools: [{ name: 'present', description: 'Present a file',
            parameters: { path: { type: 'string', required: true } } }],
        };
        if (op === 'product_office_execute' && workspacePath) return {
          files: [{ name: 'evidence.pdf', path: `${workspacePath}/evidence.pdf`, bytes: 12 }],
        };
        unexpected.push(op); throw new Error(`Unexpected capability: ${op}`);
      }
      case 'design_memory_get_settings': return structuredClone(DEFAULT_DESIGN_MEMORY_SETTINGS);
      case 'github_skills_request': return [];
      case 'cloud_canvas_layer_catalog': return { split: [{ creditsPerRequest: '12', creditsPerOutputImage: '3', maxOutputImages: 4 }] };
      case 'chat_create_file': {
        const { fileName, format, content, conversationId } = args.request as Record<string, unknown>;
        if (format !== 'txt' || typeof fileName !== 'string' || !/^[a-z0-9-]+\.txt$/.test(fileName) || typeof content !== 'string' || !conversations.has(String(conversationId))) throw new Error('Unexpected TXT request');
        const id = crypto.randomUUID(), path = join(directory, `${id}-${fileName}`), bytes = new TextEncoder().encode(content);
        await writeFile(path, bytes, { flag: 'wx' });
        return { files: [{ id, name: fileName, path, format, mimeType: 'text/plain', size: bytes.byteLength }] };
      }
      case 'chat_read_public_page_source': return { url: args.url, status: 200, truncated: false, html: '<html><title>Fixture</title><main>Public text</main></html>' };
      case 'chat_web_search': {
        const response = searchResponses.shift();
        if (!response) { unexpected.push(cmd); throw new Error('Unexpected search request'); }
        if (response instanceof Error) throw response;
        return response;
      }
      case 'chat_read_attachment_page': {
        expect(args.attachmentId).toBe('research-notes');
        const offset = Number(args.offset);
        expect([0, 8000, 16000, 24000]).toContain(offset);
        return { attachmentId: args.attachmentId, fileName: 'notes.txt', offset, totalBytes: 32000,
          text: 'x'.repeat(8000), nextOffset: offset === 24000 ? null : offset + 8000 };
      }
      default: unexpected.push(cmd); throw new Error(`Unexpected IPC: ${cmd}`);
    }
  });

  // Vitest uses Node. A component returning null needs only ReactDOM's event container,
  // not a mock hook dispatcher: ref identity, effects, rerenders and unmount are real.
  const storage = new Map<string, string>();
  const local = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) };
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout, localStorage: local });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null });
  Object.assign(win, { document: doc });
  vi.stubGlobal('window', win); vi.stubGlobal('document', doc); vi.stubGlobal('localStorage', local); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml' });
  function Probe({ profile }: { profile: 'chat' | 'canvas' }) {
    hook = useChatRuntime({ model: 'fixture', approvalMode: 'auto', executeTool: execute, resolveAttachmentUrl: async () => png,
      prepareCanvasRhinoTurn: withRhinoBridge ? prepareRhino : undefined,
      productProfile: profile, webSearchAvailable, getActiveCanvasId: () => canvasTarget, onGeneratedMediaReady: insertImage, confirmFullPermission });
    return null;
  }
  root = createRoot(container as unknown as HTMLElement);
  renderRuntime = async (profile = 'canvas') => { await act(async () => { root!.render(createElement(Probe, { profile })); }); };
  await renderRuntime();
  expect(hook.loading).toBe(false); expect(hook.activeConversationId).toBeTruthy();
});
afterEach(async () => {
  try {
    await act(async () => { root?.unmount(); storageGate?.wait.resolve(); replyGate?.resolve(); summaryGate?.resolve(); });
    for (const name of await fileNames()) await unlink(join(directory, name));
    await rmdir(directory);
    expect(unexpected, 'unhandled native effects').toEqual([]);
    expect(forbiddenEffect).not.toHaveBeenCalled();
    expect(legacy(), 'model calls must use only desktop_dsh_turn').toEqual([]);
  } finally { vi.unstubAllGlobals(); }
});

async function start(text: string, attachments: PendingChatAttachment[] = []) {
  const index = turns.length; let done!: Promise<boolean>;
  await act(async () => { done = hook.sendMessage(text, attachments); await vi.waitFor(() => expect(turns.length).toBe(index + 1)); });
  return { t: turns[index], done };
}
async function toolReply(t: Turn, round: number, tool: ChatProviderToolCall, isError = false) {
  const matching = () => argsFor('desktop_dsh_tool_result').filter(r => r.requestId === t.request.requestId && r.callId === tool.id);
  await act(async () => {
    toolRound(t, round, tool);
    await vi.waitFor(() => expect(matching().length || [...toolRows.values()].some(row =>
      row.toolName === tool.name && row.status === 'awaiting-approval')).toBeTruthy());
  });
  const pending = hook.pendingToolApproval;
  if (pending && ['generate_image', 'generate_video'].includes(tool.name)) {
    expect(pending.toolName).toBe(tool.name);
    await act(async () => { await hook.resolveToolApproval(pending.id, await reviewChatApproval(t.conversationId, pending, true)); });
  }
  await vi.waitFor(() => expect(matching()).toHaveLength(1));
  const [reply] = matching(); expect(reply).toMatchObject({ ...scope(t), round, callId: tool.id, isError });
  return reply.output;
}
async function complete(turn: Awaited<ReturnType<typeof start>>, round: number, answer: string) {
  await act(async () => { finish(turn.t, round, answer); await turn.done; });
  const [assistant] = persisted(turn.t.conversationId);
  expect(assistant).toMatchObject({ content: answer, status: 'completed' });
  return assistant;
}

async function waitForPermissionHandoff(original: Turn) {
  await act(async () => {
    await vi.waitFor(() => expect(argsFor('desktop_dsh_cancel')).toContainEqual(scope(original)));
    expect(turns).toHaveLength(1);
    original.native.reject(new Error('cancelled'));
    await vi.waitFor(() => expect(turns).toHaveLength(2));
  });
}

describe('desktop DSH cutover: mounted product hook at the native boundary', () => {
  it.each(['chat', 'canvas'] as const)('reattaches scoped live reconnect counts and clears them on progress or cancellation in %s', async profile => {
    await renderRuntime(profile);
    const first = await start('Hello');
    const firstId = persisted(first.t.conversationId)[0].id;
    const reconnect = (requestId: string, attempt: number, limit?: number) =>
      emitStream(requestId, { kind: 'status', stage: 'reconnecting', retryAttempt: attempt, retryLimit: limit });
    await act(async () => { reconnect(providerId(first.t, 1), 2, 5); });
    expect(hook.reconnectLabels.get(firstId)).toBe('正在重新连接 · 2/5');
    await act(async () => { await hook.newConversation(); });
    const other = await start('Hello from another chat');
    const otherId = persisted(other.t.conversationId)[0].id;
    await act(async () => {
      reconnect(providerId(other.t, 1), 1, 5);
      reconnect(providerId(first.t, 1), 3, 5);
      reconnect(providerId(other.t, 2), 4, 5);
      reconnect(providerId(first.t, 1) + '.dsh-r-child-1', 5, 5);
      await hook.selectConversation(first.t.conversationId);
    });
    expect(hook.reconnectLabels.get(otherId)).toBe('正在重新连接 · 1/5');
    expect(hook.reconnectLabels.get(firstId)).toBe('正在重新连接 · 3/5');
    expect(hook.messages.some(message => message.id === firstId)).toBe(true);
    await act(async () => { emitStream(providerId(first.t, 1), { kind: 'status', stage: 'queued' }); });
    expect(hook.reconnectLabels.has(firstId)).toBe(false);
    await act(async () => { reconnect(providerId(first.t, 1), 7); });
    expect(hook.reconnectLabels.get(firstId)).toBe('正在重新连接 · 第 7 次');
    await toolReply(first.t, 1, call('discover', 'search_tools', { query: 'local_project' }));
    expect(hook.reconnectLabels.has(firstId)).toBe(false);
    await act(async () => {
      reconnect(providerId(first.t, 2), 4, 5);
      emitStream(providerId(first.t, 1), { kind: 'completed' });
    });
    expect(hook.reconnectLabels.get(firstId)).toBe('正在重新连接 · 4/5');
    await act(async () => { emitStream(providerId(first.t, 2), { kind: 'reasoning_delta', delta: '继续' }); });
    expect(hook.reconnectLabels.has(firstId)).toBe(false);
    await act(async () => { reconnect(providerId(first.t, 2), 2); });
    await complete(first, 2, 'Done.');
    await act(async () => {
      await hook.stop(other.t.conversationId);
      reconnect(providerId(other.t, 1), 2, 5);
      other.t.native.reject(new Error('Agent 请求已取消'));
      await other.done;
      reconnect(providerId(first.t, 2), 5);
    });
    expect(hook.reconnectLabels.size).toBe(0);
    expect(persisted(other.t.conversationId)[0].status).toBe('cancelled');
    expect(JSON.stringify(argsFor('chat_upsert_message'))).not.toContain('正在重新连接');
  });

  it.each([
    '已尝试重新连接 5 次，后台仍未收到本次请求。网络恢复后可继续。',
    '已尝试重新连接 5 次，暂时无法确认后台是否收到本次请求。',
  ])('retains the native exhausted submission outcome: %s', async diagnostic => {
    const { t, done } = await start('Hello');
    await act(async () => {
      emitStream(t.request.requestId, { kind: 'status', stage: 'reconnecting', retryAttempt: 5, retryLimit: 5 });
      emitStream(t.request.requestId, { kind: 'error', error: diagnostic });
      t.native.reject(new Error(diagnostic));
      await done;
    });
    expect(persisted(t.conversationId)[0]).toMatchObject({ content: diagnostic, status: 'error' });
    expect(hook.reconnectLabels.size).toBe(0);
    expect(turns).toHaveLength(1);
  });

  it.each(['chat', 'canvas'] as const)('builds from real image parts and revises the same local model in %s', async profile => {
    withRhinoBridge = true;
    await renderRuntime(profile);
    const first = await start('请根据这张参考图建模，做一个法兰模型。', [{ id: 'flange-ref', type: 'image', path: 'reference.png', mimeType: 'image/png' }]);
    expect(first.t.request.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])).toContainEqual(
      expect.objectContaining({ type: 'image_url', image_url: { url: png, detail: 'high' } }));
    const discovery = await toolReply(first.t, 1, call('find', 'search_tools', { query: '建模' }));
    expect(discovery).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: 'create_forma_model' })]) });
    const create = { operation: 'build', title: '法兰', code: formaSource };
    const receipt = await toolReply(first.t, 2, call('build', 'create_forma_model', create));
    expect(argsFor('chat_forma_model')).toEqual([{ ...create, conversationId: first.t.conversationId }]);
    expect(receipt).toMatchObject({ modelId: formaModelId, revision: 1, operation: 'build', source: 'forma-model', imageCount: 1,
      files: [expect.objectContaining({ format: 'glb', path: 'C:/fixture/forma/rev-1/scene.glb', previewPath: 'C:/fixture/forma/rev-1/preview.png' })] });
    expect(argsFor('desktop_dsh_tool_result').find(r => r.callId === 'build')?.observationImages).toEqual([renderedPng]);
    const message = await complete(first, 3, '已对照预览完成模型。无标尺的尺寸按比例估算。');
    const build = message.toolCalls.find(c => c.toolName === 'create_forma_model')!;
    expect(getGeneratedFilesFromToolCall(build)).toMatchObject([{ name: '法兰.glb', revision: 1 }]);
    expect(build.resultJson).not.toContain('data:image/');
    const next = await start('把孔径加大一点。');
    expect(next.t.conversationId).toBe(first.t.conversationId);
    expect(next.t.request.messages.some(m => typeof m.content === 'string' && m.content.includes('本对话已生成的模型') && m.content.includes(formaModelId))).toBe(true);
    const read = await toolReply(next.t, 1, call('read', 'create_forma_model', { operation: 'read', modelId: formaModelId }));
    expect(read).toMatchObject({ code: formaSource, revision: 1, modelId: formaModelId });
    expect(read).not.toHaveProperty('files');
    const revise = { operation: 'build', modelId: formaModelId, expectedRevision: 1, code: formaSource.replace('0.5', '0.6') };
    expect(await toolReply(next.t, 2, call('revise', 'create_forma_model', revise))).toMatchObject({ revision: 2, modelId: formaModelId, imageCount: 1 });
    await act(async () => { finish(next.t, 3, '已加大孔径。'); await next.done; });
    expect(argsFor('chat_forma_model')[2]).toEqual({ ...revise, conversationId: first.t.conversationId });
    expect(prepareRhino).not.toHaveBeenCalled();
    expect(argsFor('read_local_image_data_url').map(a => a.path)).toEqual(['C:/fixture/forma/rev-1/preview.png', 'C:/fixture/forma/rev-2/preview.png']);
  });

  it('keeps the delivered GLB when its final preview cannot be observed', async () => {
    previewAvailable = false;
    const turn = await start('建模一个法兰。');
    const receipt = await toolReply(turn.t, 1, call('build', 'create_forma_model', { operation: 'build', code: formaSource }));
    expect(receipt).toMatchObject({ files: [expect.objectContaining({ format: 'glb' })], imageCount: 0 });
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('observationImages');
    await act(async () => { finish(turn.t, 2, '模型及预览均已核对。'); await turn.done; });
    expect(persisted(turn.t.conversationId)[0].content).toContain('视觉自检尚未完成');
    expect(argsFor('chat_forma_model')).toHaveLength(1);
  });

  it('reads a historical revision in read-only mode without issuing a new file or demanding a build', async () => {
    const original = await start('请建模一个法兰。');
    await toolReply(original.t, 1, call('create', 'create_forma_model', { operation: 'build', code: formaSource }));
    await complete(original, 2, '法兰模型已完成。');
    nativePermission = 'read_only';
    const inspect = await start('只读，解释上次法兰的孔径。');
    expect(await toolReply(inspect.t, 1, call('history', 'create_forma_model', { operation: 'read', modelId: formaModelId, expectedRevision: 1 })))
      .toMatchObject({ code: formaSource, revision: 1 });
    const answer = '上次已生成的法兰用了半径 0.5 的圆柱切孔，直径为 1。';
    await act(async () => { finish(inspect.t, 2, answer); await inspect.done; });
    const message = persisted(inspect.t.conversationId)[1];
    expect(message).toMatchObject({ content: answer, status: 'completed' });
    expect(message.toolCalls.flatMap(getGeneratedFilesFromToolCall)).toEqual([]);
    expect(argsFor('read_local_image_data_url')).toHaveLength(1);
    expect(argsFor('chat_forma_model').map(a => a.operation)).toEqual(['build', 'read']);
  });

  it('lets the next model round inspect the final PNG before accepting finish_task', async () => {
    const turn = await start('按这张参考图建模。', [{ id: 'ref', type: 'image', path: 'ref.png' }]);
    const build = call('create', 'create_forma_model', { operation: 'build', code: formaSource });
    const early = call('early', 'finish_task', { summary: '已核对。' });
    await act(async () => {
      roundFrame(turn.t, 1, [build, early]);
      for (const item of [build, early]) {
        turn.t.events.onmessage({ type: 'tool', ...scope(turn.t), round: 1, callId: item.id, name: item.name, arguments: item.arguments });
        await vi.waitFor(() => expect(argsFor('desktop_dsh_tool_result').some(r => r.callId === item.id)).toBe(true));
      }
    });
    expect(argsFor('desktop_dsh_tool_result')).toMatchObject([
      { callId: 'create', isError: false, observationImages: [renderedPng] }, { callId: 'early', isError: true },
    ]);
    const final = await toolReply(turn.t, 2, call('verified', 'finish_task', { summary: '已核对模型轮廓。' }));
    expect(final).toEqual({ summary: '已核对模型轮廓。' });
    await act(async () => {
      turn.t.events.onmessage({ type: 'local_done', ...scope(turn.t), round: 2, summary: '已核对模型轮廓。' });
      turn.t.native.resolve({ requestId: providerId(turn.t, 2), content: '已核对模型轮廓。', toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'completed', content: '已核对模型轮廓。' });
    expect(argsFor('chat_forma_model')).toHaveLength(1);
  });

  it('prevents fabricated delivery when a modeling turn produces only prose twice', async () => {
    const turn = await start('帮我建模一个法兰。');
    await act(async () => { finish(turn.t, 1, '模型已完成。'); await vi.waitFor(() => expect(turns).toHaveLength(2)); });
    await act(async () => { finish(turns[1], 1, '已生成模型。'); await turn.done; });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'error', content: expect.stringContaining('没有收到模型构建回执') });
    expect(argsFor('chat_forma_model')).toEqual([]);
  });

  it('narrows the schema in read-only mode and rejects host identity in model arguments', async () => {
    nativePermission = 'read_only';
    const turn = await start('只读，查看模型。');
    expect(turn.t.request.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({
      name: 'create_forma_model', parameters: expect.objectContaining({ properties: expect.objectContaining({ operation: { type: 'string', enum: ['read'] } }) }),
    }) }));
    await toolReply(turn.t, 1, call('forbidden', 'create_forma_model', { operation: 'build', code: formaSource }), true);
    await toolReply(turn.t, 2, call('spoof', 'create_forma_model', { operation: 'read', conversationId: 'other', modelId: formaModelId }), true);
    expect(argsFor('chat_forma_model')).toEqual([]);
    await complete(turn, 3, '当前仅可读取本对话的模型。');
  });

  it('accepts a truthful finish_task explanation of a read-only build refusal', async () => {
    nativePermission = 'read_only';
    const turn = await start('帮我建模一个法兰。');
    await toolReply(turn.t, 1, call('blocked', 'create_forma_model', { operation: 'build', code: formaSource }), true);
    const summary = '当前仅可读取本对话的模型，本轮没有生成新的 GLB。';
    expect(await toolReply(turn.t, 2, call('finish', 'finish_task', { summary }))).toEqual({ summary });
    await act(async () => {
      turn.t.events.onmessage({ type: 'local_done', ...scope(turn.t), round: 2, summary });
      turn.t.native.resolve({ requestId: providerId(turn.t, 2), content: summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'completed', content: summary });
    expect(argsFor('chat_forma_model')).toEqual([]);
  });

  it.each(['请用 Blender 做一个可编辑的 .blend 模型', '请用 Rhino 建模，保存为 .3dm'])('preserves the explicitly requested model engine: %s', async request => {
    const turn = await start(request);
    expect(turn.t.request.tools).not.toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'create_forma_model' }) }));
    await complete(turn, 1, '需要指定软件的执行环境。');
  });

  it('finds and runs Blender tools when the connected catalog exceeds the wallet limit', async () => {
    nativePermission = 'full';
    mcpNames = Array.from({ length: 120 }, (_, i) => 'mcp__fixture__tool_' + i);
    const name = 'mcp__blender__get_scene_info';
    mcpNames.push(name);
    await renderRuntime('chat');
    const turn = await start('请用 Blender MCP 查看场景。');
    expect(JSON.stringify(turn.t.request.messages)).toContain('启动命令返回后，限时等待并重试只读探测');
    expect(turn.t.request.tools.length).toBeGreaterThan(100); // Local IPC catalog, narrowed by Rust before billing.
    const search = (id: string, round: number, query: string, offset = 0) =>
      toolReply(turn.t, round, call(id, 'search_tools', { query, offset }));
    expect(await search('next-page', 1, 'fixture', 115)).toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name: 'mcp__fixture__tool_119' })]),
    });
    expect(await search('discover', 2, 'BLENDER')).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name })]) });
    expect(await toolReply(turn.t, 3, call('scene', name, {}))).toMatchObject({ objectCount: 3 });
    nativePermission = 'workspace';
    await toolReply(turn.t, 4, call('after-downgrade', name, {}), true);
    expect(argsFor('desktop_harness_capability').filter(row => (row.request as { operation: string }).operation === 'mcp_call')).toHaveLength(1);
    await complete(turn, 5, '已查询场景。');
  });

  it('searches the scoped catalog for built-in and installed plugin tools in a small chat', async () => {
    pluginTestEnabled = true;
    await renderRuntime('chat');
    const turn = await start('查找网页工具。');
    for (const [i, [query, name]] of [['联网搜索', 'web_search'], [scraper, scraper]].entries()) {
      expect(await toolReply(turn.t, i + 1, call('lookup-' + i, 'search_tools', { query }))).toMatchObject({
        tools: expect.arrayContaining([expect.objectContaining({ name })]),
      });
    }
    expect(await toolReply(turn.t, 3, call('hidden', 'search_tools', { query: 'secretxyz' }))).toMatchObject({ tools: [] });
    await complete(turn, 4, '查询完成。');
  });

  it('continues a local computer turn after invalid arguments and forwards a corrected command exactly once', async () => {
    nativePermission = 'full';
    await renderRuntime('chat');
    const turn = await start('查看本机的软件注册信息。');
    const args = { operation: 'run_command', command: registryQuery, timeoutMs: 20000 };
    const bad = await toolReply(turn.t, 1, call('bad-timeout', 'local_computer', { ...args, timeoutMs: -1 }), true);
    expect(bad).toMatchObject({ error: expect.stringContaining('timeoutMs') });
    expect([...toolRows.values()]).toContainEqual(expect.objectContaining({ status: 'error', resultJson: JSON.stringify(bad) }));
    expect(argsFor('desktop_harness_local_tool')).toHaveLength(0);
    await toolReply(turn.t, 2, call('read-registry', 'local_computer', args));
    expect(argsFor('desktop_harness_local_tool')).toEqual([expect.objectContaining({ tool: 'local_computer', args })]);
    await complete(turn, 3, '已查询本机软件信息。');
  });

  it.each([true, false])('asks once after a Windows sandbox startup failure and honors approval %s', async approved => {
    workspacePath = directory;
    workspaceSandboxUnavailable = true;
    const decision = deferred<boolean>();
    confirmFullPermission.mockReturnValue(decision.promise);
    await renderRuntime('chat');
    const turn = await start('读取已安装插件包的清单。');
    const command = { operation: 'run', command: 'Get-Content package.json' };
    await act(async () => {
      toolRound(turn.t, 1, call('sandbox-startup', 'local_project', command));
      await vi.waitFor(() => expect(confirmFullPermission).toHaveBeenCalledTimes(1));
      expect(nativePermission).toBe('workspace');
      decision.resolve(approved);
    });
    if (approved) {
      await waitForPermissionHandoff(turn.t);
      workspaceSandboxUnavailable = false;
      await toolReply(turns[1], 1, call('retry-command', 'local_project', command));
      expect(argsFor('desktop_harness_local_tool')).toHaveLength(2);
      await complete({ ...turn, t: turns[1] }, 2, '已完成。');
    } else {
      await toolReply(turn.t, 2, call('retry-denied', 'local_project', command), true);
      expect(argsFor('desktop_harness_local_tool')).toHaveLength(1);
      await complete(turn, 3, '保持当前权限。');
    }
    expect(confirmFullPermission).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('continues the original message after approval and respects refusal (%s)', async approved => {
    confirmFullPermission.mockResolvedValue(approved);
    const name = 'mcp__blender__get_scene_info';
    mcpNames = [name];
    await renderRuntime('chat');
    const text = '读取当前 Blender 场景。';
    const turn = await start(text);
    const request = call('permission', 'request_full_permission', { reason: '需要连接本机 Blender。' });
    if (approved) {
      await act(async () => { toolRound(turn.t, 1, request); });
      await waitForPermissionHandoff(turn.t);
      expect(JSON.stringify(turns[1].request.messages)).toContain(text);
      expect(turns[1].conversationId).toBe(turn.t.conversationId);
      const found = await toolReply(turns[1], 1, call('lookup', 'search_tools', { query: 'blender' }));
      expect(found).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name })]) });
      await toolReply(turns[1], 2, call('scene', name, {}));
      await complete({ ...turn, t: turns[1] }, 3, '已读取场景。');
      expect(persisted(turn.t.conversationId)).toHaveLength(1);
      expect([...messages.values()].filter(m => m.role === 'user')).toHaveLength(1);
    } else {
      expect(await toolReply(turn.t, 1, request)).toMatchObject({ approved: false });
      await toolReply(turn.t, 2, call('denied-again', 'request_full_permission', { reason: '同一个操作。' }));
      await complete(turn, 3, '保持当前权限。');
      expect(turns).toHaveLength(1);
    }
    expect(nativePermission).toBe(approved ? 'full' : 'workspace');
    expect(confirmFullPermission).toHaveBeenCalledTimes(1);
  });

  it('sends desktop companion text in the active conversation and returns the reply from that turn', async () => {
    await renderRuntime('chat');
    const first = await start('这是一条旧消息。');
    await complete(first, 1, '这是上一轮回复。');
    let reply!: ReturnType<typeof sendDesktopPluginMessage>;
    await act(async () => {
      reply = sendDesktopPluginMessage('桌宠发来的消息。', hook);
      await vi.waitFor(() => expect(turns).toHaveLength(2));
      expect(turns[1].conversationId).toBe(first.t.conversationId);
      expect(JSON.stringify(turns[1].request)).toContain('桌宠发来的消息。');
      finish(turns[1], 1, '这一句回到桌宠。');
      await expect(reply).resolves.toEqual({ status: 'completed', text: '这一句回到桌宠。' });
    });
  });

  it('shows and persists a generic busy message for an upstream model failure', async () => {
    await renderRuntime('chat');
    const turn = await start('请继续回答');
    await act(async () => {
      turn.t.native.reject(new Error('UPSTREAM_UNAVAILABLE: Agent 渠道请求失败：private-channel-42: HTTP 400'));
      await turn.done;
    });
    const [message] = persisted(turn.t.conversationId);
    expect(message).toMatchObject({ status: 'error', content: '模型服务返回 HTTP 400，本次请求没有取得可用回复。' });
    expect(JSON.stringify(persisted(turn.t.conversationId))).not.toContain('private-channel-42');
    messages.set(message.id, {
      ...message,
      content: '请求未完成：UPSTREAM_UNAVAILABLE: Agent 渠道请求失败：private-channel-42: HTTP 400',
    });
    const history = await listChatMessages(turn.t.conversationId);
    expect(history.messages.find(row => row.id === message.id)?.content).toBe('模型服务返回 HTTP 400，本次请求没有取得可用回复。');
  });

  it('relays real failed and passing command receipts, permits repair, and completes after the project review', async () => {
    projectHooksEnabled = true;
    workspacePath = directory;
    await writeFile(join(directory, 'value.txt'), '41');
    await writeFile(join(directory, 'check.mjs'), `import { readFileSync } from 'node:fs';\nif (readFileSync('value.txt', 'utf8') !== '42') { console.log('expected 42'); process.exitCode = 1; } else console.log('check passed');\n`);
    await renderRuntime('chat');
    const turn = await start('检查项目测试并修复失败项。');
    expect(turn.t.request.tools.map(tool => (tool.function as { name: string }).name)).not.toContain(projectHookTool);
    const projectCall = async (round: number, id: string, args: Record<string, unknown>) => {
      const output = await toolReply(turn.t, round, call(id, 'local_project', args));
      expect(hook.pendingToolApproval).toBeNull();
      return output;
    };
    const command = { operation: 'run', command: 'node check.mjs' };
    expect(await projectCall(1, 'failed-test', command)).toMatchObject({ exitCode: 1, pluginFeedback: [{ plugin: 'project-check-fixture' }] });
    expect(await toolReply(turn.t, 2, call('too-early', 'finish_task', { summary: '完成' }), true)).toMatchObject({ kind: 'project_plugin_review' });
    await toolReply(turn.t, 3, call('read-actual-file', 'local_project', { operation: 'read', path: 'value.txt' }));
    await projectCall(4, 'repair-file', { operation: 'write', path: 'value.txt', content: '42', version: 'v1' });
    expect(await projectCall(5, 'passing-test', command)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('check passed') });
    const summary = '项目已修复，复测通过。';
    expect(await toolReply(turn.t, 6, call('actual-finish', 'finish_task', { summary }))).toEqual({ summary });
    await act(async () => {
      turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 6, summary });
      turn.t.native.resolve({ requestId: providerId(turn.t, 6), content: summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'completed', content: summary });
    expect(ackIds()).toEqual(Array.from({ length: 6 }, (_, index) => providerId(turn.t, index + 1)));
  });

  it('asks before saving a scheduled chat and sends each admitted run through the wallet turn', async () => {
    await renderRuntime('chat');
    const active = hook.activeConversationId;
    const turn = await start('每天九点自动汇总项目记录。');
    const request = { title: '项目日报', prompt: '汇总项目记录', target: 'current', kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' };
    await act(async () => {
      toolRound(turn.t, 1, call('schedule', 'schedule_create', request));
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.toolName === 'schedule_create' && row.status === 'awaiting-approval')).toBe(true));
    });
    const pending = hook.pendingToolApproval!;
    expect(JSON.parse(pending.resultJson ?? '')).toMatchObject({ proposal: { automation: { conversationId: active, kind: 'daily' } } });
    expect(argsFor('desktop_harness_capability').filter(args => (args.request as { operation: string }).operation === 'automation_save')).toHaveLength(0);
    await act(async () => {
      await hook.resolveToolApproval(pending.id, await reviewChatApproval(turn.t.conversationId, pending, true));
    });
    expect(argsFor('desktop_harness_capability')).toContainEqual({ request: { operation: 'automation_save', spec: {
      ...request, target: 'existing', conversationId: active,
    } } });
    await complete(turn, 2, '已保存项目日报。');

    const id = crypto.randomUUID();
    const conversationId = `chat-conversation-automation-${id}`;
    let run!: ReturnType<typeof hook.executeAutomationRun>;
    await act(async () => {
      run = hook.executeAutomationRun({ id, title: request.title, prompt: request.prompt, conversationId, account: 'a'.repeat(64), createConversation: true });
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    const scheduled = turns[1];
    expect(scheduled.conversationId).toBe(conversationId);
    expect(argsFor('desktop_dsh_turn')[1]).toMatchObject({ expectedWalletAccount: 'a'.repeat(64) });
    expect(scheduled.request.tools).not.toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'schedule_create' }) }));
    let outcome;
    await act(async () => { finish(scheduled, 1, '项目记录已汇总。'); outcome = await run; });
    expect(outcome).toBe('completed');
    expect(hook.activeConversationId).toBe(active);
    expect(messages.get(`chat-assistant-automation-${id}`)).toMatchObject({ status: 'completed', content: '项目记录已汇总。' });
    expect(ackIds()).toContain(scheduled.request.requestId);
  });

  it('migrates legacy full-coverage themes and preserves explicitly targeted styles', () => {
    const light = { background: '#faf4e6', surface: '#fff9ec', text: '#312014', muted: '#614b36', border: '#c3a985', accent: '#824e1b', onAccent: '#ffffff' };
    const dark = { background: '#221a15', surface: '#30231a', text: '#fff2d9', muted: '#d7bfa1', border: '#766047', accent: '#e9b974', onAccent: '#261508' };
    const workspaceId = crypto.randomUUID();
    const notesId = crypto.randomUUID();
    localStorage.setItem('drawer_native_themes_v1', JSON.stringify({ activeId: workspaceId, themes: [
      { id: workspaceId, name: 'Legacy theme', targets: ['chat', 'sidebar', 'notes'], light, dark },
      { id: notesId, name: 'Notes only', targets: ['notes'], light, dark },
    ] }));
    setDrawerVisualStyle(workspaceId);
    const saved = JSON.parse(localStorage.getItem('drawer_native_themes_v1')!);
    expect(saved).toMatchObject({ version: 2, activeId: workspaceId,
      themes: [{ id: workspaceId, targets: ['workspace'] }, { id: notesId, targets: ['notes'] }] });
    const { id: _id, ...workspace } = saved.themes[0];
    const theme = parseDrawerTheme(workspace);
    expect(drawerThemeCovers(theme, 'chat')).toBe(true);
    expect(drawerThemeCovers(saved.themes[1], 'workspace')).toBe(false);
    expect(drawerThemeVariables(theme, true)).toMatchObject({ '--drawer-theme-background': dark.background });
    expect(drawerThemeVariables(theme, false)).toMatchObject({ '--drawer-theme-background': light.background });
    const customLayout = parseDrawerTheme({ ...theme, layout: { chatWidth: 880, sidebarWidth: 280 }, texture: 'paper' });
    expect(drawerThemeVariables(customLayout, false)).toMatchObject({
      '--drawer-theme-chat-width': '880px', '--drawer-theme-sidebar-width': 'min(65vw, 280px)',
      '--drawer-theme-chat-texture': expect.stringContaining('repeating-linear-gradient'),
    });
    expect(() => parseDrawerTheme({ ...customLayout, targets: ['notes'] })).toThrow(/宽度/);
    expect(() => parseDrawerTheme({ ...customLayout, texture: 'url(https://example.test/asset.png)' })).toThrow(/内置|背景/);
  });

  it('offers personal pets in desktop chat and rejects image IDs outside this conversation', async () => {
    await renderRuntime('chat');
    const turn = await start('帮我做一个小猫桌宠');
    expect(turn.t.request.tools).toContainEqual(expect.objectContaining({
      function: expect.objectContaining({ name: 'create_desktop_pet' }),
    }));
    const denied = await toolReply(turn.t, 1, call('pet', 'create_desktop_pet', {
      label: '团子', attachmentId: 'another-chat-image',
    }), true);
    expect(denied).toMatchObject({ error: expect.stringContaining('图片附件') });
    expect(argsFor('desktop_pet_show')).toHaveLength(0);
    await act(async () => { finish(turn.t, 2, '请重新选择图片。'); await turn.done; });
  });

  it('uses the image generated in this turn as the personal pet without asking for an upload', async () => {
    await renderRuntime('chat');
    generateImage.mockResolvedValueOnce({ media: [{ id: 'ferret-art', url: png, type: 'image' }] });
    vi.stubGlobal('Image', class { src = ''; async decode() {} });
    const library = await import('../../drawer/personalDesktopPets');
    const save = vi.spyOn(library, 'saveAndShowPersonalPet').mockResolvedValue({ label: '雪团', saved: true, shown: true });
    try {
      const turn = await start('画一只水彩风的雪貂，把这张静态图做成桌宠');
      await toolReply(turn.t, 1, call('art', 'generate_image', { prompt: '水彩雪貂，透明背景' }));
      const reply = await toolReply(turn.t, 2, call('pet', 'create_desktop_pet', {
        label: '雪团', attachmentId: 'latest_generated', layout: 'single',
      }));
      expect(save).toHaveBeenCalledWith('雪团', png, expect.any(String));
      expect(reply).toMatchObject({ saved: true, shown: true });
      expect(generateImage).toHaveBeenCalledTimes(1);
      await complete(turn, 3, '雪团已显示。');
    } finally { save.mockRestore(); }
  });

  it('selects a plugin palette and restores the preceding native theme when disabled', () => {
    const light = { background: '#ffffff', surface: '#ffffff', text: '#101010', muted: '#565656', border: '#acacac', accent: '#304070', onAccent: '#ffffff' };
    const dark = { background: '#161616', surface: '#202020', text: '#fafafa', muted: '#c4c4c4', border: '#555555', accent: '#badaff', onAccent: '#161616' };
    const nativeId = crypto.randomUUID();
    const key = 'drawer_native_themes_v1';
    localStorage.setItem(key, JSON.stringify({ version: 2, activeId: nativeId,
      themes: [{ id: nativeId, name: 'Local', targets: ['workspace'], light, dark }] }));
    const nord = { id: 'nord', colorScheme: 'dark', colors: { background: '#2e3440', surface: '#3b4252',
      text: '#eceff4', muted: '#d8dee9', accent: '#88c0d0', border: '#3d434e', onAccent: '#2e3440' } };
    syncWorkbenchPluginThemes([nord, { id: 'unsafe', colorScheme: 'dark', colors: { background: 'url(https://example.test/)' } }]);
    setDrawerVisualStyle('dsh:nord');
    let saved = JSON.parse(localStorage.getItem(key)!);
    expect(saved.activeId).toBe('dsh:nord');
    expect(saved.pluginThemes).toHaveLength(1);
    expect(saved.pluginThemes[0].dark).toEqual(nord.colors);
    syncWorkbenchPluginThemes([]);
    saved = JSON.parse(localStorage.getItem(key)!);
    expect(saved).toMatchObject({ activeId: nativeId, themes: [{ id: nativeId }], pluginThemes: [] });
  });

  it('requires a host capability check and saves a reviewed theme against the requested native surfaces', async () => {
    await renderRuntime('chat');
    const turn = await start(`${DRAWER_PLUGIN_ADAPTATION_REQUEST}将插件样式应用到现有聊天和原生便签。`);
    const theme = { name: '暖纸测试', targets: ['chat', 'notes'],
      light: { background: '#faf4e6', surface: '#fff9ec', text: '#312014', muted: '#614b36', border: '#c3a985', accent: '#824e1b', onAccent: '#ffffff' },
      dark: { background: '#221a15', surface: '#30231a', text: '#fff2d9', muted: '#d7bfa1', border: '#766047', accent: '#e9b974', onAccent: '#261508' } };
    const premature = await toolReply(turn.t, 1, call('before-inspect', 'apply_drawer_theme', theme), true);
    expect(premature).toMatchObject({ error: expect.stringContaining('先检查') });
    const host = await toolReply(turn.t, 2, call('inspect', 'inspect_drawer_plugin_host', { integration: 'native', pluginName: 'dsh-theme-holo' }));
    expect(host).toMatchObject({ integration: 'native', nativeTheme: { tool: 'apply_drawer_theme', surfaces: { workspace: '整个工作台' } }, extensionPackage: null,
      installedPlugins: { status: 'verified', totalInstalled: 2, entries: [{ name: 'dsh-theme-holo', version: '1.0.10', installed: true,
        enabled: true, activeHostEntry: true, hasLoadError: false }] } });
    expect(JSON.stringify(host)).not.toMatch(/private|disabled-plugin|marketplace-only/);
    expect(turn.t.request.tools).not.toContainEqual(expect.objectContaining({
      function: expect.objectContaining({ name: expect.stringMatching(/^dsh_plugin__.*holo/) }),
    }));
    const substitute = await toolReply(turn.t, 3, call('substitute', 'create_dsh_plugin', { name: 'another-notes-panel' }), true);
    expect(substitute).toMatchObject({ error: expect.stringContaining('原生界面') });
    const unreadable = await toolReply(turn.t, 4, call('invalid-colors', 'apply_drawer_theme', { ...theme, light: { ...theme.light, text: theme.light.background } }), true);
    expect(unreadable).toMatchObject({ outcome: 'needs_adjustment', error: expect.stringContaining('对比度不足') });
    expect(hook.pendingToolApproval).toBeNull();
    expect(localStorage.getItem('drawer_native_themes_v1')).toBeNull();
    await act(async () => {
      toolRound(turn.t, 5, call('native-theme', 'apply_drawer_theme', theme));
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'awaiting-approval')).toBe(true));
    });
    const pending = hook.pendingToolApproval!;
    expect(pending?.toolName).toBe('apply_drawer_theme');
    expect(JSON.parse(pending.resultJson ?? '')).toMatchObject({ proposal: { drawerTheme: theme } });
    await act(async () => {
      const approved = await reviewChatApproval(turn.t.conversationId, pending, true);
      await hook.resolveToolApproval(pending.id, approved);
    });
    const library = JSON.parse(localStorage.getItem('drawer_native_themes_v1')!);
    expect(library).toMatchObject({ activeId: library.themes[0].id, themes: [theme] });
    await complete(turn, 6, '已应用到现有聊天和便签。');
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps plugin approval within its bundle and turn, and skips duplicate unsupported pages before approval', async () => {
    pluginTestEnabled = true;
    await renderRuntime('chat');
    const turn = await start('用 dsh-scrape-webpage 读取项目文档。');
    const archive = 'https://example.com/plugin.tgz';
    const page = 'https://example.com/docs';
    const review = async (t: Turn, round: number, tool: ChatProviderToolCall, allowAll: boolean) => {
      await act(async () => {
        toolRound(t, round, tool);
        await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'awaiting-approval')).toBe(true));
      });
      const pending = hook.pendingToolApproval!;
      expect(pending?.toolName).toBe(tool.name);
      await act(async () => {
        const approved = await reviewChatApproval(t.conversationId, pending, true);
        await hook.resolveToolApproval(pending.id, approved, false, allowAll);
      });
    };
    await review(turn.t, 1, call('archive', scraper, { url: archive }), true);
    const receipts = () => argsFor('desktop_harness_capability').map(args => args.request as Record<string, unknown>);
    const preparedBefore = receipts().filter(r => r.operation === 'plugin_prepare').length;
    const blocked = await toolReply(turn.t, 2, call('repeat-archive', scraper, { url: archive + '#download' }), true);
    expect(blocked).toMatchObject({ reusedUnsupportedPageCallId: expect.any(String) });
    expect(receipts().filter(r => r.operation === 'plugin_prepare')).toHaveLength(preparedBefore);
    await toolReply(turn.t, 3, call('fetch-docs', scraper, { url: page }));
    expect(hook.pendingToolApproval).toBeNull();
    await review(turn.t, 4, call('other-bundle', otherPluginTool, { url: page }), false);
    const assistant = await complete(turn, 5, '已读到文档。');
    expect(visibleTraceCalls(assistant.toolCalls).map(row => row.status)).toEqual(['error', 'completed', 'completed']);
    const next = await start('用 dsh-scrape-webpage 再读一次文档。');
    await review(next.t, 1, call('new-turn', scraper, { url: page }), false);
    await act(async () => { finish(next.t, 2, '已再次读取。'); await next.done; });
    expect(receipts().filter(r => r.operation === 'plugin_call')).toHaveLength(4);
  });

  it('repairs an invalid draft and syntax in the same turn before requesting approval', async () => {
    await renderRuntime('chat');
    const turn = await start('请为灵感抽屉创建一个标注插件。');
    const draft = { name: 'annotation-fixture', description: 'An annotation plugin',
      panel: { title: '标注', source: 'function Panel() {\nreturn @\n}' } };
    const missingName = await toolReply(turn.t, 1, call('invalid-draft', 'create_dsh_plugin', { ...draft, name: '' }), true);
    expect(missingName).toMatchObject({ kind: PLUGIN_DRAFT_REPAIR, section: 'draft', remainingRepairs: 2 });
    expect(hook.pendingToolApproval).toBeNull();
    const syntax = await toolReply(turn.t, 2, call('invalid-panel', 'create_dsh_plugin', draft), true);
    expect(syntax).toMatchObject({ kind: PLUGIN_DRAFT_REPAIR, section: 'panel', line: 2, remainingRepairs: 1 });
    expect(hook.pendingToolApproval).toBeNull();
    const finishEarly = await toolReply(turn.t, 3, call('early-finish', 'finish_task', { summary: '结束' }), true);
    expect(finishEarly).toMatchObject({ kind: PLUGIN_DRAFT_REPAIR });

    const corrected = { ...draft, panel: { ...draft.panel, source: 'function Panel() { return null; }' } };
    await act(async () => {
      toolRound(turn.t, 4, call('fixed-panel', 'create_dsh_plugin', corrected));
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'awaiting-approval')).toBe(true));
    });
    const pending = hook.pendingToolApproval!;
    const trace = visibleTraceCalls(persisted(turn.t.conversationId)[0].toolCalls);
    expect(trace.map(row => row.status)).toEqual(['awaiting-approval']);
    expect(execute).not.toHaveBeenCalled();
    await act(async () => { await hook.resolveToolApproval(pending.id, true); });
    expect(execute).toHaveBeenCalledTimes(1);
    await act(async () => { finish(turn.t, 5, '修复细节不应出现在最终结果。'); await turn.done; });
    const assistant = persisted(turn.t.conversationId)[0];
    expect(assistant.status).toBe('completed');
    expect(assistant.content).toContain('已保存插件包');
    expect(visibleTraceCalls(assistant.toolCalls).map(row => row.status)).toEqual(['completed']);
    expect(turns).toHaveLength(1);
  });

  it('ends with a plain delivery outcome when automatic plugin repair is exhausted', async () => {
    await renderRuntime('chat');
    const turn = await start('请为灵感抽屉创建一个标注插件。');
    const draft = { name: 'annotation-fixture', description: 'An annotation plugin',
      panel: { title: '标注', source: 'function Panel() {\nreturn @\n}' } };
    for (let round = 1; round <= MAX_PLUGIN_DRAFT_REPAIRS; round++) {
      await toolReply(turn.t, round, call('invalid-' + round, 'create_dsh_plugin', draft), true);
    }
    const lastRound = MAX_PLUGIN_DRAFT_REPAIRS + 1;
    await act(async () => {
      toolRound(turn.t, lastRound, call('invalid-last', 'create_dsh_plugin', draft));
      await vi.waitFor(() => expect(argsFor('desktop_dsh_cancel')).toContainEqual(scope(turn.t)));
      turn.t.native.reject(new Error('DSH stopped'));
      await turn.done;
    });
    const assistant = persisted(turn.t.conversationId)[0];
    expect(assistant.status).toBe('error');
    expect(assistant.content).toContain('插件界面第 2 行未通过校验');
    expect(assistant.content).toContain('Invalid or unexpected token');
    expect(visibleTraceCalls(assistant.toolCalls, true).map(call => call.toolName)).toEqual(['create_dsh_plugin']);
    expect(execute).not.toHaveBeenCalled();
    expect(hook.pendingToolApproval).toBeNull();
  });

  it('resumes one premature final from the rejected source and keeps the reason on a follow-up', async () => {
    await renderRuntime('chat');
    const first = await start('为灵感抽屉做个吸塑偏差推演插件。');
    const draft = { name: 'forming-preview', description: 'preview',
      panel: { title: '偏差推演', source: 'function Panel() {\\nreturn @\\n}' } };
    await toolReply(first.t, 1, call('bad-panel', 'create_dsh_plugin', draft), true);
    await act(async () => {
      finish(first.t, 2, '稍后继续。');
      await vi.waitFor(() => expect(turns).toHaveLength(2));
      expect(JSON.stringify(turns[1].request.messages)).toContain('forming-preview');
      expect(JSON.stringify(turns[1].request.messages)).toContain('Invalid or unexpected token');
      finish(turns[1], 1, '没有交付。');
      await first.done;
    });
    expect(persisted(first.t.conversationId)[0]).toMatchObject({ status: 'error', content: expect.stringContaining('插件界面第 2 行') });
    const second = await start('咋没给我做');
    expect(JSON.stringify(second.t.request.messages)).toContain('上一份未保存的插件草稿');
    expect(JSON.stringify(second.t.request.messages)).toContain('forming-preview');
    const corrected = { ...draft, panel: { ...draft.panel, source: 'function Panel() { return null; }' } };
    await act(async () => {
      toolRound(second.t, 1, call('repair-panel', 'create_dsh_plugin', corrected));
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'awaiting-approval')).toBe(true));
    });
    await act(async () => {
      await hook.resolveToolApproval(hook.pendingToolApproval!.id, true);
      finish(second.t, 2, '已保存。');
      await second.done;
    });
    expect(persisted(second.t.conversationId).slice(-1)[0].content).toContain('已保存插件包');
  });

  it.each(['read_ui_design_guidance', 'not_a_session_tool'])('reports a batch rejected for %s once without blaming the last proposed file read', async name => {
    workspacePath = directory;
    await renderRuntime('chat');
    const first = await start('读取工作区里的 sample.txt');
    const reason = '模型请求了本轮未提供的工具（' + name + '），本批工具没有执行。';
    await act(async () => {
      roundFrame(first.t, 1, [
        call('guide', name, {}),
        call('read', 'local_project', { operation: 'read', path: 'sample.txt' }),
      ]);
      await vi.waitFor(() => expect(toolRows.size).toBe(2));
      first.t.native.reject(new Error(reason));
      await first.done;
    });
    expect(persisted(first.t.conversationId)[0]).toMatchObject({ status: 'error', content: '请求未完成：' + reason });
    expect(execute).not.toHaveBeenCalled();
  });

  it('allows one new generation after a settled empty plugin response and reports a second output limit', async () => {
    await renderRuntime('chat');
    const first = await start('给灵感抽屉做一个单位换算插件。');
    const reason = '模型达到了单轮输出长度上限，回复不完整，本批工具没有执行。';
    await act(async () => {
      roundFrame(first.t, 1, []);
      first.t.native.reject(new Error(reason));
      await vi.waitFor(() => expect(turns).toHaveLength(2));
      expect(JSON.stringify(turns[1].request.messages)).toContain('控制实现长度');
      roundFrame(turns[1], 1, []);
      turns[1].native.reject(new Error(reason));
      await first.done;
    });
    expect(turns).toHaveLength(2);
    expect(execute).not.toHaveBeenCalled();
    expect(persisted(first.t.conversationId)[0]).toMatchObject({ status: 'error', content: expect.stringContaining('输出长度上限') });
  });

  it('assembles recorded panel sections in order and saves only the approved complete function', async () => {
    await renderRuntime('chat');
    const t = await start('请为灵感抽屉制作一个长界面插件。');
    const name = 'staged-preview';
    const first = 'function Panel({React}) {\n/*' + 'x'.repeat(7597) + '*/';
    const second = "return React.createElement('b', null, 'ready'); }";
    await toolReply(t.t, 1, call('outoforder', 'stage_plugin_panel', { name, part: 2, source: second }), true);
    await toolReply(t.t, 2, call('first', 'stage_plugin_panel', { name, part: 1, source: first }));
    await toolReply(t.t, 3, call('last', 'stage_plugin_panel', { name, part: 2, source: second }));
    expect(execute).not.toHaveBeenCalled();
    await act(async () => {
      toolRound(t.t, 4, call('save', 'create_dsh_plugin', { name, description: 'test', panel: { title: '预览', source: '@staged-panel:2' } }));
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'awaiting-approval')).toBe(true));
    });
    const proposal = [...toolRows.values()].find(row => row.toolName === 'create_dsh_plugin')!;
    expect(JSON.parse(proposal.argumentsJson).panel.source).toBe(first + '\n' + second);
    await act(async () => {
      await hook.resolveToolApproval(hook.pendingToolApproval!.id, true);
      finish(t.t, 5, '已保存。'); await t.done;
    });
    expect(persisted(t.t.conversationId)[0].content).toContain('已保存插件包');
  });

  it('resubmits a split plugin proposal through a fresh named call and requires consent', async () => {
    await renderRuntime('chat');
    const first = await start('帮我开发一个灵感抽屉内置插件。');
    const draft = { name: 'retained-panel', description: 'test',
      panel: { title: '查看', source: 'function Panel() { return null; }' } };
    await act(async () => {
      roundFrame(first.t, 1, [call('header', 'create_dsh_plugin', {}), call('body', 'tool', draft)]);
      await vi.waitFor(() => expect(toolRows.size).toBe(2));
      first.t.native.reject(new Error('模型请求了本轮未提供的工具，本批工具没有执行。'));
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    const retained = [...toolRows.values()].find(row => row.toolName === 'tool')!;
    expect(retained.status).toBe('error');
    expect(JSON.stringify(turns[1].request.messages)).toContain(retained.id);
    expect(execute).not.toHaveBeenCalled();
    await act(async () => {
      toolRound(turns[1], 1, call('fresh-call', 'create_dsh_plugin', { draftId: retained.id }));
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'awaiting-approval')).toBe(true));
    });
    expect(hook.pendingToolApproval).not.toBeNull();
    await act(async () => {
      await hook.resolveToolApproval(hook.pendingToolApproval!.id, true);
      finish(turns[1], 2, '已保存。');
      await first.done;
    });
    expect(persisted(first.t.conversationId)[0]).toMatchObject({ status: 'completed', content: expect.stringContaining('retained-panel') });
  });

  it('regenerates a historical saved plugin from its original request and requires a new approval', async () => {
    await renderRuntime('chat');
    const prompt = '请为灵感抽屉创建一个标注插件。';
    const first = await start(prompt);
    const draft = { name: 'annotation-fixture', description: 'An annotation plugin',
      panel: { title: '标注', source: 'function Panel() { return null; }' } };
    const save = async (turn: Turn, callId: string, name: string) => {
      await act(async () => {
        toolRound(turn, 1, call(callId, 'create_dsh_plugin', { ...draft, name }));
        await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'awaiting-approval')).toBe(true));
      });
      expect(hook.pendingToolApproval?.toolName).toBe('create_dsh_plugin');
    };
    await save(first.t, 'first-draft', draft.name);
    await act(async () => { await hook.resolveToolApproval(hook.pendingToolApproval!.id, true); });
    await act(async () => { finish(first.t, 2, '已保存。'); await first.done; });
    const [original] = persisted(first.t.conversationId);
    expect(original).toMatchObject({ status: 'completed', content: expect.stringContaining('已保存插件包') });
    const followup = await start('换个话题，帮我想一个名字。');
    await act(async () => { finish(followup.t, 1, '这是一条后续回答。'); await followup.done; });
    const originalRows = structuredClone([...messages.values()]);

    let retryDone!: Promise<boolean>;
    await act(async () => {
      retryDone = hook.retryLast(original.id);
      await vi.waitFor(() => expect(turns).toHaveLength(3));
    });
    const retry = turns[2];
    expect(retry.request.messages[retry.request.messages.length - 1]).toMatchObject({ role: 'user', content: prompt });
    expect(JSON.stringify(retry.request.messages)).not.toContain('换个话题');
    const tools = retry.request.tools.map(tool => (tool.function as { name: string }).name);
    expect(tools).toContain('create_dsh_plugin');
    for (const name of ['create_file', 'generate_image', 'create_agent']) expect(tools).not.toContain(name);
    await save(retry, 'second-draft', 'annotation-retry');
    expect(execute).toHaveBeenCalledTimes(1);
    await act(async () => { await hook.resolveToolApproval(hook.pendingToolApproval!.id, true); });
    await act(async () => { finish(retry, 2, '已保存新版本。'); expect(await retryDone).toBe(true); });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(hook.messages.slice(0, originalRows.length).map(message => message.id)).toEqual(originalRows.map(message => message.id));
    for (const row of originalRows) expect(messages.get(row.id)).toEqual(row);
  });

  it('publishes the concrete goal status only for explicit automatic goal rounds', async () => {
    await renderRuntime('chat');
    saveWorkspacePreferences(hook.activeConversationId, { ...defaultWorkspacePreferences, goal: '核对三个标注' });
    const ordinary = await start('查看目标。');
    expect(ordinary.t.request.tools.map(tool => tool.function)).not.toContainEqual(expect.objectContaining({ name: 'goal_progress' }));
    await complete(ordinary, 1, '目标已保存。');
    const run = await start('按会话目标自动推进（第 1/3 轮）。');
    expect(run.t.request.tools.map(tool => tool.function)).toContainEqual(expect.objectContaining({ name: 'goal_progress' }));
    const progress = { state: 'continue', detail: '已核对第一条，下一轮检查剩余两条。' };
    expect(await toolReply(run.t, 1, call('goal-progress', 'goal_progress', progress))).toEqual(progress);
    await act(async () => { finish(run.t, 2, '第一条已核对。'); await run.done; });
    const assistant = persisted(run.t.conversationId).find(message => message.content === '第一条已核对。');
    expect(assistant?.toolCalls.some(tool => tool.toolName === 'goal_progress' && tool.status === 'completed')).toBe(true);
  });

  it('continues a terminal cloud video failure through local rendering and publishes the verified result', async () => {
    workspacePath = directory;
    await renderRuntime('chat');
    generateImage.mockRejectedValueOnce(new ChatCloudVideoFailed('云任务已失败'));
    const turn = await start('做一段 5 秒视频。');
    const video = { prompt: '五秒动画。', duration: 5 };
    expect(await toolReply(turn.t, 1, call('cloud', 'generate_video', video), true)).toMatchObject({ kind: 'local_video_fallback' });
    expect(await toolReply(turn.t, 2, call('cloud-again', 'generate_video', video), true)).toMatchObject({ kind: 'local_video_fallback' });
    expect(generateImage).toHaveBeenCalledOnce();
    await toolReply(turn.t, 3, call('render', 'local_project', { operation: 'run', command: 'node render.mjs' }));
    expect(hook.pendingToolApproval).toBeNull();
    const published = await toolReply(turn.t, 4, call('publish', 'local_video', { operation: 'publish', path: 'launch.mp4' }));
    expect(published).toMatchObject({ media: [{ type: 'video', path: 'C:/fixture/launch.mp4' }] });
    const assistant = await complete(turn, 5, '视频已完成。');
    expect(assistant.toolCalls.some(tool => tool.toolName === 'local_video' && tool.status === 'completed')).toBe(true);
  });

  it('uses the installed image recipe and its defaults in workspace permission', async () => {
    await renderRuntime('chat');
    generateImage.mockResolvedValueOnce({ media: [{ id: 'poster', path: 'C:/fixture/poster.png', type: 'image' }] });
    const turn = await start('用「线条汉字海报」玩法画一张图（recipe: builtin:striped-hanzi-poster）。万事如意');
    expect(argsFor('desktop_harness_capability')).toContainEqual({ conversationId: turn.t.conversationId,
      request: { operation: 'plugin_image_recipe_read', ref: 'builtin:striped-hanzi-poster' } });
    expect(turn.t.request.tools.map(tool => tool.function)).toMatchObject([{ name: 'generate_image' }, { name: 'search_tools' }]);
    await toolReply(turn.t, 1, call('image', 'generate_image', { prompt: 'Red and gold', count: 5 }));
    expect(generateImage).toHaveBeenCalledExactlyOnceWith('generate_image', expect.objectContaining({
      count: 1, aspectRatio: '2:3', prompt: 'Off-white with cool blue stripes. Text: 万事如意. Date: 2027.01.01 星期五.',
    }), expect.objectContaining({ conversationId: turn.t.conversationId }));
    const assistant = await complete(turn, 2, '已生成线条汉字海报。');
    expect(assistant.toolCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'read_image_recipe', status: 'completed' }),
      expect.objectContaining({ toolName: 'generate_image', status: 'completed' }),
    ]));
  });

  it.each([
    ['', 'the subject in the supplied reference image(s)'], ['画什么：画我家猫', '画我家猫'],
  ])('keeps the attached subject with a watercolor recipe %s', async (detail, subject) => {
    await renderRuntime('chat');
    generateImage.mockResolvedValueOnce({ media: [{ id: 'result', path: 'watercolor.png', type: 'image' }] });
    const turn = await start('用「写意水彩」玩法画一张图（recipe: builtin:loose-watercolor-wash）。' + detail,
      [{ id: 'cat-reference', type: 'image', path: 'cat.png', mimeType: 'image/png' }]);
    await toolReply(turn.t, 1, call('image', 'generate_image', { prompt: 'a red fox' }));
    expect(generateImage).toHaveBeenCalledExactlyOnceWith('generate_image', expect.objectContaining({
      prompt: expect.stringContaining(subject), referenceImages: ['cat.png'],
    }), expect.objectContaining({ conversationId: turn.t.conversationId }));
    expect(generateImage).not.toHaveBeenCalledWith('generate_image', expect.objectContaining({ prompt: expect.stringContaining('red fox') }), expect.any(Object));
    await complete(turn, 2, '完成');
  });

  it('prepares the kid crayon draft with the reference attached to the current message', async () => {
    await renderRuntime('chat');
    const turn = await start('用「小朋友画的」玩法画一张图（recipe: builtin:kid-crayon-redraw）。\n参考图已附上：照片或插画。',
      [{ id: 'kid-reference', type: 'image', path: 'picture.png', mimeType: 'image/png' }]);
    expect(turn.t.request.tools.map(tool => tool.function)).toMatchObject([{ name: 'generate_image' }, { name: 'search_tools' }]);
    generateImage.mockResolvedValueOnce({ media: [{ id: 'drawing', path: 'drawing.png', type: 'image' }] });
    await toolReply(turn.t, 1, call('image', 'generate_image', { prompt: 'ignored' }));
    expect(generateImage).toHaveBeenCalledExactlyOnceWith('generate_image', expect.objectContaining({
      prompt: 'Make the uploaded picture look as if it was drawn by a five-year-old child.\n\nUse the supplied images in this order: A photo or illustration',
      referenceImages: ['picture.png'], count: 1,
    }), expect.objectContaining({ conversationId: turn.t.conversationId }));
    await complete(turn, 2, '完成');
  });

  it.each([
    ['用「已有玩法」玩法画一张图（recipe: mine:missing）。', '图片插件找不到这个玩法'],
    ['用「小朋友画的」玩法画一张图（recipe: builtin:kid-crayon-redraw）。\n参考图已附上：照片或插画。', '「小朋友画的」需要 1 张参考图，请在这条消息里附上图片后重试。'],
  ])('reports the recipe failure once and stops before model dispatch for %s', async (draft, reason) => {
    await renderRuntime('chat');
    await act(async () => {
      await hook.sendMessage(draft);
    });
    expect(turns).toHaveLength(0);
    expect(generateImage).not.toHaveBeenCalled();
    expect(persisted(hook.activeConversationId!)).toMatchObject([{
      status: 'error', content: '读取图片玩法失败：' + reason,
      toolCalls: [expect.objectContaining({ toolName: 'read_image_recipe', status: 'error', resultJson: JSON.stringify({ error: reason }) })],
    }]);
  });

  it.each([
    ['chat', 'original-board', false, false],
    ['canvas', 'original-board', true, true],
    ['canvas', 'original-board', true, false],
    ['canvas', 'switched-board', false, false],
  ] as const)('requires a canvas node receipt for image placement in %s with %s (insertion %s, receipt %s)', async (profile, endingCanvas, inserts, receivesReceipt) => {
    await renderRuntime(profile);
    canvasTarget = 'original-board';
    generateImage.mockImplementationOnce(async () => {
      canvasTarget = endingCanvas;
      return { media: [{ id: 'generated', path: 'C:/fixture/generated.png', type: 'image' }] };
    });
    if (receivesReceipt) insertImage.mockResolvedValueOnce('canvas-node');
    const turn = await start('请生成一张橙色圆形图案。');
    const output = await toolReply(turn.t, 1, call('image', 'generate_image', { prompt: '橙色圆形' }));
    expect(generateImage).toHaveBeenCalledTimes(1);
    expect(output).toMatchObject({ media: [{ id: 'generated' }] });
    expect(insertImage).toHaveBeenCalledTimes(inserts ? 1 : 0);
    if (inserts) expect(insertImage).toHaveBeenCalledWith(expect.objectContaining({ id: 'generated' }), {
      canvasId: 'original-board', conversationId: turn.t.conversationId,
    });
    if (receivesReceipt) expect(output).toMatchObject({ canvasInsertion: {
      canvasId: 'original-board', nodes: [{ mediaId: 'generated', nodeId: 'canvas-node' }],
    } });
    else expect(output).not.toHaveProperty('canvasInsertion');
    const claim = '图片已生成并自动加入画布。';
    await act(async () => { finish(turn.t, 2, claim); await turn.done; });
    expect(persisted(turn.t.conversationId)).toMatchObject([{
      status: 'completed', content: receivesReceipt ? claim : '已生成 1 张图片，结果保留在对话中。',
    }]);
  });

  it('runs a canvas render followed by a reference edit without an approval round trip', async () => {
    canvasTarget = 'design-board';
    generateImage.mockResolvedValueOnce({ media: [{ id: 'poster', path: 'poster.png', type: 'image' }] });
    const first = await start('可以帮我画一只猫吗？');
    await toolReply(first.t, 1, call('poster', 'generate_image', { prompt: '一只猫' }));
    await act(async () => { finish(first.t, 2, '已画好。'); await first.done; });

    generateImage.mockResolvedValueOnce({ media: [{ id: 'revision', path: 'revision.png', type: 'image' }] });
    const next = await start('把刚才那张的背景换成蓝色');
    expect(next.t.conversationId).toBe(first.t.conversationId);
    await toolReply(next.t, 1, call('revise', 'edit_image', { prompt: '蓝色背景', sourceImageId: 'poster' }));
    await act(async () => { finish(next.t, 2, '已改成蓝色背景。'); await next.done; });

    expect(generateImage).toHaveBeenCalledTimes(2);
    expect(generateImage).toHaveBeenLastCalledWith('edit_image', expect.objectContaining({ referenceImages: ['poster.png'] }),
      expect.objectContaining({ conversationId: next.t.conversationId, canvasId: canvasTarget, signal: expect.any(AbortSignal) }));
    expect(argsFor('desktop_harness_capability').filter(row =>
      (row.request as { operation: string }).operation === 'approval_review')).toHaveLength(0);
    expect(argsFor('chat_upsert_tool_call').some(row => (row.call as ChatToolCall)?.status === 'awaiting-approval')).toBe(false);
  });

  it('redraws a delivered canvas image from its card, preserving the first receipt and limiting the new turn', async () => {
    canvasTarget = 'design-board';
    const first = await start('可以帮我画一只猫吗？');
    generateImage.mockResolvedValueOnce({ media: [{ id: 'cat', path: 'cat.png', type: 'image' }] });
    await toolReply(first.t, 1, call('draw', 'generate_image', { prompt: '猫' }));
    await act(async () => { finish(first.t, 2, '已画好。'); await first.done; });
    const original = structuredClone(persisted(first.t.conversationId)[0]);
    const confirm = vi.fn(async () => false);
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = hook.retryLast(original.id, confirm, 'cat');
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    const redraw = turns[1];
    const names = redraw.request.tools.map(tool => (tool.function as { name: string }).name);
    expect(names).toContain('generate_image');
    for (const other of ['create_file', 'local_project', 'run_workflow', 'generate_video']) expect(names).not.toContain(other);
    generateImage.mockResolvedValueOnce({ media: [{ id: 'redrawn', path: 'redrawn.png', type: 'image' }] });
    await toolReply(redraw, 1, call('draw-again', 'generate_image', { prompt: '猫' }));
    await act(async () => { finish(redraw, 2, '已重新生成。'); expect(await pending).toBe(true); });
    expect(confirm).not.toHaveBeenCalled();
    expect(generateImage).toHaveBeenCalledTimes(2);
    expect(messages.get(original.id)).toEqual(original);
    expect(persisted(first.t.conversationId)).toHaveLength(2);
  });

  it('does not resubmit an unsettled sibling job when its delivered image card is clicked', async () => {
    canvasTarget = 'design-board';
    const first = await start('画两张猫图');
    generateImage.mockResolvedValueOnce({ media: [{ id: 'cat', path: 'cat.png', type: 'image' }] })
      .mockRejectedValueOnce(new Error('IMAGE_TASK_RECOVERY_REQUIRED: 原任务结果待确认'));
    await toolReply(first.t, 1, call('draw-two', 'generate_image', { prompt: '猫', count: 2 }));
    await act(async () => { finish(first.t, 2, '收到其中一张。'); await first.done; });
    const original = structuredClone(persisted(first.t.conversationId)[0]);
    const decline = vi.fn(async () => false);
    await act(async () => { expect(await hook.retryLast(original.id, decline, 'cat')).toBe(false); });
    expect(decline).toHaveBeenCalledExactlyOnceWith('upstream');
    expect(turns).toHaveLength(1);
    expect(generateImage).toHaveBeenCalledTimes(2);
    expect(messages.get(original.id)).toEqual(original);
  });

  it.each(['canvas', 'chat'] as const)('routes a two-reference batch through the %s approval boundary', async profile => {
    canvasTarget = 'design-board';
    await renderRuntime(profile);
    const attachments = ['first', 'second'].map(id => ({ id, path: id + '.png', type: 'image' as const, mimeType: 'image/png' }));
    const { t, done } = await start('这两张都换成蓝底吧', attachments);
    const batch = call('both', 'batch_image_operation', { mode: 'one_per_image', instruction: '逐张换蓝底' });
    if (profile === 'chat') {
      await act(async () => {
        toolRound(t, 1, batch);
        await vi.waitFor(() => expect([...toolRows.values()].some(c => c.status === 'awaiting-approval')).toBe(true));
      });
      expect(generateImage).not.toHaveBeenCalled();
      await act(async () => { await hook.resolveToolApproval(hook.pendingToolApproval!.id, false); await done; finish(t, 2, ''); });
      return;
    }
    for (const { id } of attachments) generateImage.mockResolvedValueOnce({ media: [{ id: id + '-blue', path: id + '-blue.png', type: 'image' }] });
    // The provider can return a read alongside the batch in the same round.
    const calls = [call('lookup', 'list_workflows', {}), batch];
    await act(async () => {
      roundFrame(t, 1, calls);
      for (const tool of calls) t.events.onmessage({ type: 'tool', ...scope(t), round: 1, callId: tool.id, name: tool.name, arguments: tool.arguments });
      await vi.waitFor(() => expect(argsFor('desktop_dsh_tool_result').map(row => [row.callId, row.isError]))
        .toEqual(calls.map(tool => [tool.id, false])));
    });
    expect(generateImage).toHaveBeenCalledTimes(2);
    for (const { path } of attachments) expect(generateImage).toHaveBeenCalledWith('generate_image', expect.objectContaining({ referenceImages: [path] }),
      expect.objectContaining({ conversationId: t.conversationId, canvasId: canvasTarget, signal: expect.any(AbortSignal) }));
    expect(hook.pendingToolApproval).toBeNull();
    await act(async () => { finish(t, 2, '两张都已完成。'); await done; });
  });

  it('offers and runs the Office plugin only on an enabled canvas with a bound project', async () => {
    const hasPresent = (turn: Turn) => turn.request.tools.some(tool => (tool.function as { name: string }).name === 'present');
    workspacePath = 'C:/fixture';
    enableDshCanvasPlugin('canvas-on', 'dsh-office');
    canvasTarget = 'canvas-off';
    const isolated = await start('Can this canvas use Office?');
    expect(hasPresent(isolated.t)).toBe(false);
    await complete(isolated, 1, 'Office unavailable.');

    await act(async () => { await hook.newConversation(); });
    canvasTarget = 'canvas-on';
    const enabled = await start('Deliver the existing evidence PDF.');
    expect(hasPresent(enabled.t)).toBe(true);
    const present = enabled.t.request.tools.find(tool => (tool.function as { name: string }).name === 'present');
    expect(present).toMatchObject({ function: { parameters: { required: ['path'], properties: { path: { type: 'string' } } } } });
    const output = await toolReply(enabled.t, 1, call('present-evidence', 'present', { path: 'evidence.pdf' }));
    expect(output).toMatchObject({ source: 'dsh-office', files: [{ name: 'evidence.pdf', size: 12 }] });
    expect(argsFor('desktop_harness_capability').some(args => (args.request as Record<string, unknown>).projectRevision === 'workspace-revision')).toBe(true);
    await act(async () => { finish(enabled.t, 2, 'Evidence delivered.'); await enabled.done; });
    expect(persisted(enabled.t.conversationId).flatMap(m => m.toolCalls).flatMap(getGeneratedFilesFromToolCall)).toEqual([
      expect.objectContaining({ name: 'evidence.pdf', path: 'C:/fixture/evidence.pdf' }),
    ]);
  });

  it('uses the real A result to write B, then displays the native final text and a readable file card', async () => {
    const turn = await start('List the workflow and save its description as a text file.');
    const { t } = turn;
    expect(t.request.tools.map(tool => (tool.function as { name: string }).name)).toEqual(expect.arrayContaining(['list_workflows', 'create_file']));
    const a = await toolReply(t, 1, call('A', 'list_workflows', { query: 'cutover' })) as { workflows: { description: string }[] };
    expect(a.workflows).toEqual([{ id: workflow.id, name: workflow.label, description: workflow.hint }]);
    const content = `Result A: ${a.workflows[0].description}\n已写入。\n`;
    const b = await toolReply(t, 2, call('B', 'create_file', txt('receipt.txt', content))) as { files: { id: string; name: string }[] };
    expect(b.files).toHaveLength(1);
    const answer = `Native final: ${b.files[0].name} (${b.files[0].id})`;
    const assistant = await complete(turn, 3, answer);
    expect(hook.messages.find(m => m.id === assistant.id)?.content).toBe(answer);
    expect(assistant.toolCalls.map(c => [c.toolName, c.status])).toEqual([['list_workflows', 'completed'], ['create_file', 'completed']]);
    const cards = assistant.toolCalls.flatMap(getGeneratedFilesFromToolCall);
    expect(cards).toHaveLength(1); const [card] = cards;
    expect(await fileNames()).toEqual([`${b.files[0].id}-receipt.txt`]);
    expect(card).toMatchObject({ id: b.files[0].id, name: 'receipt.txt', format: 'txt', path: join(directory, `${b.files[0].id}-receipt.txt`), size: new TextEncoder().encode(content).length });
    expect(await readFile(card.path, 'utf8')).toBe(content);
    expect(execute.mock.calls.map(([name]) => name)).toEqual(['list_workflows', 'create_file']);
    expect(ackIds()).toEqual([1, 2, 3].map(n => providerId(t, n)));
    expect(ipc.mock.calls.map(([cmd]) => cmd).filter(cmd => ['desktop_dsh_turn','agent_ack_wallet_task','desktop_dsh_tool_result','chat_create_file'].includes(cmd))).toEqual([
      'desktop_dsh_turn','agent_ack_wallet_task','desktop_dsh_tool_result','agent_ack_wallet_task','chat_create_file','desktop_dsh_tool_result','agent_ack_wallet_task',
    ]);
  });

  it('shows the model’s opening before a tool runs and retains it beside the final answer', async () => {
    await renderRuntime('chat');
    const turn = await start('Check the installed workflows.');
    const { t } = turn;
    const firstReply = '我先查找已经安装的工作流。';
    const lookup = call('lookup', 'list_workflows', { query: 'cutover' });
    expect(t.request.messages[0].content).toContain('第一次工具调用前');
    await act(async () => {
      roundFrame(t, 1, [lookup], firstReply);
      await vi.waitFor(() => expect(ackIds()).toContain(providerId(t, 1)));
    });
    expect(execute).not.toHaveBeenCalled();
    const step = expect.objectContaining({ type: 'progress', detail: firstReply });
    expect(hook.messages.find(message => message.role === 'assistant')?.thinkingSteps).toEqual(expect.arrayContaining([step]));
    await act(async () => {
      t.events.onmessage({ type: 'tool', ...scope(t), round: 1, callId: lookup.id, name: lookup.name, arguments: lookup.arguments });
      await vi.waitFor(() => expect(argsFor('desktop_dsh_tool_result')).toHaveLength(1));
    });
    const result = await complete(turn, 2, '已确认有一个工作流。');
    expect(result).toMatchObject({ content: '已确认有一个工作流。', thinkingSteps: expect.arrayContaining([step]) });
  });

  it('persists a pure-text receipt before acknowledging it; no product tool or second request', async () => {
    const { t, done } = await start('Reply with one sentence.');
    const content = 'Only the DSH text.';
    storageGate = { matches: row => row.content === content, entered: false, wait: deferred<void>() };
    await act(async () => { finish(t, 1, content); await vi.waitFor(() => expect(storageGate!.entered).toBe(true)); });
    expect(ackIds()).toEqual([]);
    await act(async () => { storageGate!.wait.resolve(); await done; });
    expect(persisted(t.conversationId)).toMatchObject([{ status: 'completed', content, toolCalls: [] }]);
    expect(ackIds()).toEqual([t.request.requestId]); expect(turns).toHaveLength(1); expect(execute).not.toHaveBeenCalled();
  });

  it('persists all 130 tool results from one completed Responses batch and acknowledges its charge once', async () => {
    await renderRuntime('chat');
    const turn = await start('检查安装的工作流。');
    const { t } = turn;
    const calls = Array.from({ length: 130 }, (_, i) => call('lookup-' + i, 'list_workflows', { query: 'workflow-' + i }));
    const result = { requestId: t.request.requestId, content: '', toolCalls: calls, finishReason: 'completed',
      usage: { walletCharge: { requestId: t.request.requestId, credits: '0.75' } } };
    await act(async () => {
      t.events.onmessage({ type: 'round', ...scope(t), round: 1, result });
      for (const tool of calls) t.events.onmessage({ type: 'tool', ...scope(t), round: 1, callId: tool.id, name: tool.name, arguments: tool.arguments });
      await vi.waitFor(() => expect(argsFor('desktop_dsh_tool_result')).toHaveLength(calls.length));
    });
    expect(ackIds()).toEqual([t.request.requestId]);
    expect(argsFor('desktop_dsh_tool_result').map(r => [r.callId, r.isError])).toEqual(calls.map(c => [c.id, false]));
    const message = await complete(turn, 2, '工作流检查完毕。');
    expect(message.toolCalls.map(c => [c.argumentsJson, c.status])).toEqual(calls.map(c => [c.arguments, 'completed']));
    expect(toolRows.size).toBe(calls.length);
    expect(message.usage).toMatchObject({ settledCredits: '0.75', charges: { [t.request.requestId]: '0.75' } });
    expect(ackIds()).toEqual([t.request.requestId, providerId(t, 2)]);
    expect(turns).toHaveLength(1);
  });

  it.each([false, true])('overwrites an interrupted reply in place when later messages exist: %s', async historical => {
    const { t, done } = await start('Give a plain answer.');
    await act(async () => { t.native.reject(new Error('HTTP 503 fixture offline')); await done; });
    expect(persisted(t.conversationId)).toMatchObject([{ status: 'error', content: expect.stringContaining('503') }]);
    const [failed] = persisted(t.conversationId);
    expect(failed.dshTurnId).toBe(t.request.requestId);
    expect(turns).toHaveLength(1); expect(ackIds()).toEqual([]); expect(execute).not.toHaveBeenCalled();
    if (historical) {
      const later = await start('A later question.');
      await act(async () => { finish(later.t, 1, 'A later answer.'); await later.done; });
    }
    const oldRows = structuredClone([...messages.values()]);
    const attemptCount = turns.length;
    const confirmRetry = vi.fn(async () => true);
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = hook.retryLast(failed.id, confirmRetry);
      await vi.waitFor(() => expect(turns).toHaveLength(attemptCount + 1));
    });
    const retry = turns[attemptCount];
    expect(confirmRetry).not.toHaveBeenCalled();
    expect(retry.request.requestId).not.toBe(t.request.requestId);
    expect(retry.request.messages[retry.request.messages.length - 1]).toMatchObject({ role: 'user', content: 'Give a plain answer.' });
    expect(hook.messages.find(message => message.id === failed.id)).toMatchObject({ status: 'streaming', content: '' });
    expect(hook.messages.map(message => message.id)).toEqual(oldRows.map(message => message.id));
    expect(JSON.stringify(retry.request.messages)).not.toContain('A later question.');
    await act(async () => { finish(retry, 1, 'A new answer.'); expect(await pending).toBe(true); });
    expect([...messages.keys()]).toEqual(oldRows.map(message => message.id));
    for (const row of oldRows) if (row.id !== failed.id) expect(messages.get(row.id)).toEqual(row);
    expect(messages.get(failed.id)).toMatchObject({ createdAt: failed.createdAt, status: 'completed',
      content: 'A new answer.', dshTurnId: retry.request.requestId });
    expect(argsFor('chat_upsert_message').filter(args => args.replaceAssistant)).toHaveLength(1);
  });

  it('keeps the failed reply when it cannot persist the replacement', async () => {
    const { t, done } = await start('Give a plain answer.');
    await act(async () => { t.native.reject(new Error('HTTP 503 fixture offline')); await done; });
    const [failed] = persisted(t.conversationId);
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd === 'chat_upsert_message' && args?.replaceAssistant) throw new Error('Fixture write failed');
      return previous(cmd, args);
    });
    await act(async () => { expect(await hook.retryLast(failed.id)).toBe(false); });
    expect(turns).toHaveLength(1);
    expect(messages.get(failed.id)).toEqual(failed);
    expect(hook.messages.find(message => message.id === failed.id)).toEqual(failed);
  });

  it('dispatches structured source domains to native search and dedupes per domain within the turn', async () => {
    const turn = await start('Compare published economic outlooks.');
    const query = 'economic outlook';
    const firstDomain = 'research.example.org';
    const secondDomain = 'research.example.net';
    searchResponses.push(...Array.from({ length: 4 }, () => ({ results: [] })));
    const schema = turn.t.request.tools.find(tool => (tool.function as { name: string }).name === 'web_search');
    expect(schema).toMatchObject({ function: { parameters: { properties: { queries: { maxItems: 4 } }, required: ['queries'] } } });

    const run = (round: number, args: Record<string, unknown>, isError = false) =>
      toolReply(turn.t, round, call(`search-${round}`, 'web_search', { query, ...args }), isError);
    await run(1, { sourceDomain: firstDomain, limit: 4 });
    await run(2, { sourceDomain: secondDomain, limit: 4 });
    await expect(run(3, { sourceDomain: 'RESEARCH.EXAMPLE.ORG.', query: 'Economic   Outlook' }, true))
      .resolves.toMatchObject({ error: expect.stringContaining('相同关键词和来源域名') });
    await expect(run(4, { sourceDomain: `https://${firstDomain}/outlook` }, true))
      .resolves.toMatchObject({ error: expect.stringContaining('sourceDomain') });
    await run(5, {});
    await run(6, { sourceDomain: firstDomain, query: 'annual projections' });
    await complete(turn, 7, 'No fixture pages were returned.');

    expect(argsFor('chat_web_search')).toEqual([
      { query, limit: 4, sourceDomain: firstDomain },
      { query, limit: 4, sourceDomain: secondDomain },
      { query, limit: 6 },
      { query: 'annual projections', limit: 6, sourceDomain: firstDomain },
    ]);
  });

  it('rejects five queries per batch and reaches exactly 256 before asking for synthesis', async () => {
    const turn = await start('Find primary sources for all 256 fixture topics.');
    const batch = (offset: number, count: number) =>
      ({ queries: Array.from({ length: count }, (_, index) => ({ query: `fixture topic ${offset + index}`, limit: 1 })) });
    const search = (round: number, args: Record<string, unknown>, isError = false) =>
      toolReply(turn.t, round, call(`batch-${round}`, 'web_search', args), isError);
    searchResponses.push(...Array.from({ length: 256 }, () => ({ results: [] })));
    await expect(search(1, batch(0, 5), true)).resolves.toMatchObject({ error: expect.stringContaining('1 至 4') });
    for (let index = 0; index < 64; index += 1) {
      const offset = index * 4;
      await expect(search(index + 2, batch(offset, 4))).resolves.toMatchObject({
        groups: Array.from({ length: 4 }, (_, part) => expect.objectContaining({ query: `fixture topic ${offset + part}` })),
        searchBudget: { used: offset + 4, remaining: 256 - offset - 4 },
      });
    }
    await expect(search(66, batch(256, 1), true)).resolves.toMatchObject({ error: expect.stringContaining('次数上限') });
    await complete(turn, 67, 'Search complete.');
    expect(argsFor('chat_web_search')).toHaveLength(256);
  }, 20_000);

  it('keeps a usable result from a partially failed batch and can finalize immediately', async () => {
    const turn = await start('Find the official publication date.');
    const result = { title: 'Official publication date', url: 'https://example.org/source', readStatus: 'read', content: '25 November' };
    searchResponses.push(new Error('HTTP 202'), { results: [result] });
    const args = { queries: [{ query: 'publication date' }, { query: 'published', sourceDomain: 'example.org' }] };
    const receipt = await toolReply(turn.t, 1, call('search-batch', 'web_search', args));
    expect(receipt).toMatchObject({
      results: [result], groups: [{ error: expect.stringContaining('HTTP 202') }, { resultOffset: 0, resultCount: 1 }],
      searchBudget: { used: 2, remaining: 254 }, nextStep: expect.stringContaining('直接回答'),
    });
    await complete(turn, 2, 'The official publication date is 25 November.');
    expect(argsFor('chat_web_search')).toHaveLength(2);
  });

  it('discovers the attachment reader, reads four native pages to EOF, then searches through the product executor', async () => {
    await renderRuntime('chat');
    const file: PendingChatAttachment = { id: 'research-notes', type: 'file', path: 'C:/fixture/notes.txt', mimeType: 'text/plain' };
    const turn = await start('读完附件，再核对样品的公开来源。', [file]);
    const found = await toolReply(turn.t, 1, call('find-reader', 'search_tools', { query: 'read_chat_attachment' }));
    expect(found).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: 'read_chat_attachment' })]) });
    expect(found).not.toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: 'web_search' })]) });
    const read = await toolReply(turn.t, 2, call('read-notes', 'read_chat_attachment', { attachmentId: file.id }));
    expect(read).toMatchObject({ nativePagesRead: 4, nextCursor: null });
    searchResponses.push({ results: [{ title: 'Cobalt', url: 'https://example.org/cobalt', readStatus: 'read', content: 'Verified sample.' }] });
    const result = await toolReply(turn.t, 3, call('check-source', 'web_search', { queries: [{ query: 'cobalt', sourceDomain: 'example.org' }] }));
    expect(result).toMatchObject({ searchBudget: { used: 1 }, results: [{ url: 'https://example.org/cobalt' }] });
    await complete(turn, 4, '已读完四段并核对公开来源。');
    expect(argsFor('chat_web_search')).toEqual([{ query: 'cobalt', limit: 6, sourceDomain: 'example.org' }]);
  });

  it.each(['host-disabled', 'offline', 'planning-offline'])('keeps %s search out of merged catalogs, lookup results and mixed dispatch', async mode => {
    workspacePath = directory;
    webSearchAvailable = mode !== 'host-disabled';
    await renderRuntime('chat');
    if (mode === 'planning-offline') saveWorkspacePreferences(hook.activeConversationId!, { ...defaultWorkspacePreferences, planning: true });
    const extra = vi.spyOn(workspaceTools, 'discoverDshOfficeTools').mockResolvedValue({
      projectRevision: 'fixture', tools: [{ type: 'function', function: { name: 'web_search', description: 'extra catalog',
        parameters: { type: 'object' } } }],
    });
    try {
      const turn = await start(mode === 'host-disabled' ? '核对公开来源。' : '分析这份记录。请不要联网。');
      if (mode !== 'planning-offline') expect(extra).toHaveBeenCalled();
      const names = turn.t.request.tools.map(tool => (tool.function as { name: string }).name);
      expect(names).not.toContain('web_search');
      if (mode === 'planning-offline') expect(names).not.toContain('create_file');
      const found = await toolReply(turn.t, 1, call('find-search', 'search_tools', { query: 'web_search' }));
      expect(found).not.toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: 'web_search' })]) });
      const valid = call('lookup', 'list_workflows', {});
      await act(async () => {
        roundFrame(turn.t, 2, [valid, call('unavailable', 'web_search', { query: 'fixture' })]);
        turn.t.events.onmessage({ type: 'tool', ...scope(turn.t), round: 2, callId: valid.id, name: valid.name, arguments: valid.arguments });
        await turn.done;
      });
      expect(argsFor('desktop_dsh_tool_result')).toHaveLength(1); // Only the earlier directory lookup.
      expect(argsFor('chat_web_search')).toHaveLength(0);
      expect(execute).not.toHaveBeenCalled();
    } finally { extra.mockRestore(); }
  });

  it('reads an explicitly supplied GitHub repository through the source reader without web search', async () => {
    await renderRuntime('chat');
    const turn = await start('请读取 https://github.com/example/project 的源码');
    const files = [{ repository: 'example/project', path: 'README.md' }];
    const output = await toolReply(turn.t, 1, call('read-repo', 'read_github_files', { files }));
    expect(output).toMatchObject({ files: [{ content: 'Verified source' }] });
    expect(argsFor('desktop_harness_capability')).toContainEqual({ request: { operation: 'github_public_files', files } });
    expect(argsFor('chat_web_search')).toHaveLength(0);
    await complete(turn, 2, '已读取源码。');
  });

  it.each(['text only', 'image attachment'] as const)('retries a finished failed search as a new read-only turn (%s)', async variant => {
    const prompt = 'Find an official source for next year’s global growth outlook.';
    const oldAnswer = 'Search failed before I could verify a source. Previous attempt marker.';
    const newAnswer = 'The public outlook is now available at https://example.org/outlook.';
    const firstQuery = 'global growth outlook';
    const retryQuery = 'official global growth outlook report';
    const result = { title: 'Global outlook', url: 'https://example.org/outlook', readStatus: 'read',
      content: 'The publisher released its global growth outlook.' };
    searchResponses.push(new Error('Public search providers returned HTTP 202 and HTTP 302'), { results: [result] });
    const attachment: PendingChatAttachment = { id: 'research-reference', type: 'image', path: 'reference.png', mimeType: 'image/png' };
    const hasAttachment = variant === 'image attachment';
    const first = await start(prompt, hasAttachment ? [attachment] : []);
    expect(first.t.request.tools.map(tool => (tool.function as { name: string }).name)).toContain('create_file');

    const failure = await toolReply(first.t, 1, call('search', 'web_search', { query: firstQuery, limit: 4 }), true);
    expect(failure).toMatchObject({ error: expect.stringContaining('HTTP 202') });
    const failed = await complete(first, 2, oldAnswer);
    expect(failed.toolCalls).toMatchObject([{ toolName: 'web_search', status: 'error' }]);
    const [failedSearch] = failed.toolCalls;
    const originalRows = structuredClone([...messages.values()]);
    const originalTool = structuredClone(toolRows.get(failedSearch.id));
    expect(originalTool).toMatchObject({ messageId: failed.id, status: 'error' });
    expect(argsFor('chat_web_search')).toEqual([{ query: firstQuery, limit: 4 }]);

    let retryDone!: Promise<boolean>;
    await act(async () => {
      retryDone = hook.retryLast(failed.id);
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    const [, retry] = turns;
    expect(retry.conversationId).toBe(first.t.conversationId);
    expect(retry.request.requestId).not.toBe(first.t.request.requestId);
    const catalog = retry.request.tools.map(tool => (tool.function as { name: string }).name);
    expect(catalog).toContain('web_search');
    for (const writer of ['create_file', 'create_svg', 'create_ui_prototype', 'create_layered_psd', 'run_workflow']) {
      expect(catalog).not.toContain(writer);
    }
    expect(JSON.stringify(retry.request.messages)).not.toContain(oldAnswer);
    const providerMessages = retry.request.messages;
    const latestProviderMessage = providerMessages[providerMessages.length - 1];
    expect(latestProviderMessage).toMatchObject({
      role: 'user',
      content: hasAttachment ? expect.arrayContaining([
        { type: 'text', text: prompt },
        expect.objectContaining({ type: 'image_url', image_url: expect.objectContaining({ url: png }) }),
      ]) : prompt,
    });

    const receipt = await toolReply(retry, 1, call('search', 'web_search', { query: retryQuery, limit: 4 }));
    expect(receipt).toMatchObject({ results: [result] });
    await act(async () => { finish(retry, 2, newAnswer); expect(await retryDone).toBe(true); });

    expect([...messages.values()].map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    for (const original of originalRows) expect(messages.get(original.id)).toEqual(original);
    expect(toolRows.get(failedSearch.id)).toEqual(originalTool);
    const [firstUser, , retryUser, retryAssistant] = [...messages.values()];
    expect(retryUser).toMatchObject({ content: prompt, attachments: hasAttachment ? [expect.objectContaining({
      path: attachment.path, mimeType: attachment.mimeType, messageId: retryUser.id,
    })] : [] });
    if (hasAttachment) {
      expect(retryUser.attachments[0].id).not.toBe(firstUser.attachments[0].id);
      expect(argsFor('chat_upsert_attachment').map(args => args.attachment)).toEqual([...firstUser.attachments, ...retryUser.attachments]);
    } else {
      expect(argsFor('chat_upsert_attachment')).toHaveLength(0);
    }
    expect(retryAssistant).toMatchObject({ content: newAnswer, status: 'completed', dshTurnId: retry.request.requestId,
      toolCalls: [{ toolName: 'web_search', status: 'completed', messageId: retryAssistant.id }] });
    const [retriedSearch] = retryAssistant.toolCalls;
    expect(retriedSearch.id).not.toBe(failedSearch.id);
    expect(toolRows.size).toBe(2);
    expect(toolRows.get(retriedSearch.id)).toEqual(retriedSearch);
    expect(hook.messages.map(message => message.id)).toEqual([...originalRows.map(message => message.id), retryUser.id, retryAssistant.id]);
    expect(argsFor('chat_web_search')).toEqual([{ query: firstQuery, limit: 4 }, { query: retryQuery, limit: 4 }]);
    expect(execute.mock.calls.map(([name]) => name)).toEqual(['web_search', 'web_search']);
    expect(argsFor('chat_create_file')).toHaveLength(0);
    expect(ackIds()).toEqual([providerId(first.t, 1), providerId(first.t, 2), providerId(retry, 1), providerId(retry, 2)]);
  });

  it('requires explicit confirmation before regenerating a reply with a completed file write', async () => {
    const turn = await start('Save this note to a TXT file.');
    const content = 'The original write must stay intact.';
    await toolReply(turn.t, 1, call('write-note', 'create_file', txt('note.txt', content)));
    const assistant = await complete(turn, 2, 'The note was saved.');
    const [write] = assistant.toolCalls;
    expect(write).toMatchObject({ toolName: 'create_file', status: 'completed' });
    const [file] = getGeneratedFilesFromToolCall(write);
    const originalRows = structuredClone([...messages.values()]);
    const originalTools = structuredClone([...toolRows.values()]);
    const originalFiles = await fileNames();
    const originalVisibleIds = hook.messages.map(message => message.id);

    const decline = vi.fn(async () => false);
    await act(async () => { expect(await hook.retryLast(assistant.id, decline)).toBe(false); });
    expect(decline).toHaveBeenCalledWith('tool-effects');

    expect(turns).toHaveLength(1);
    expect([...messages.values()]).toEqual(originalRows);
    expect([...toolRows.values()]).toEqual(originalTools);
    expect(hook.messages.map(message => message.id)).toEqual(originalVisibleIds);
    expect(execute.mock.calls.map(([name]) => name)).toEqual(['create_file']);
    expect(argsFor('chat_create_file')).toHaveLength(1);
    expect(await fileNames()).toEqual(originalFiles);
    expect(await readFile(file.path, 'utf8')).toBe(content);
    expect(ackIds()).toEqual([providerId(turn.t, 1), providerId(turn.t, 2)]);
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = hook.retryLast(assistant.id, async () => true);
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    await act(async () => { finish(turns[1], 1, 'A new response.'); expect(await pending).toBe(true); });
    expect(messages.get(assistant.id)).toEqual(assistant);
    expect(toolRows.get(write.id)).toEqual(write);
    expect(argsFor('chat_create_file')).toHaveLength(1);
  });

  it('loads built-in workbench guidance on demand without adding it to a normal prompt or installing a Skill', async () => {
    const { t, done } = await start('给标注工具理一下工具栏，空的时候先让我上传素材。');
    const prompt = t.request.messages.find(message => message.role === 'system')?.content;
    expect(prompt).toContain('按整段需求的语义判断');
    expect(prompt).toContain('结合用户最新的话、正在讨论的界面和参考图');
    expect(prompt).toContain('用户只要点评时给点评');
    expect(prompt).not.toContain('画布纹理、分割线和面板颜色');
    const guide = call('design-guide', 'read_ui_design_guidance', { profile: 'workbench' });
    await toolReply(t, 1, guide);
    expect(argsFor('desktop_dsh_tool_result')[0]).toMatchObject({
      callId: 'design-guide', isError: false,
      output: { profile: 'workbench', guidance: expect.arrayContaining([expect.stringContaining('主操作保持一个视觉重点')]) },
    });
    expect(argsFor('github_skills_request').every(args => (args.request as { operation: string }).operation === 'list')).toBe(true);
    await act(async () => { finish(t, 2, '把上传放在空状态的主要位置。'); await done; });
  });

  it('passes rendered layout to the model for a website-only design reference', async () => {
    const layout = { kind: 'rendered-page-layout', viewport: [1280, 800], elements: [{ tag: 'main' }] };
    const read = vi.fn(async () => layout);
    const unregister = hook.registerUiReferenceReader(read);
    try {
      const { t, done } = await start('参考 cmfpin.com 的网页做一个灵感抽屉的标注插件。');
      const guide = call('inspect-layout', 'read_ui_design_guidance', { profile: 'workbench', referenceUrl: 'https://cmfpin.com/' });
      await toolReply(t, 1, guide);
      expect(read).toHaveBeenCalledWith('https://cmfpin.com/', t.conversationId, expect.any(AbortSignal));
      expect(argsFor('desktop_dsh_tool_result')[0]).toMatchObject({
        callId: 'inspect-layout', isError: false,
        output: { reference: { status: 'rendered', layout } },
      });
      await act(async () => { finish(t, 2, '已核对渲染布局。'); await done; });
    } finally {
      unregister();
    }
  });

  it('persists a live supplement only when the native round picks it up', async () => {
    const { t, done } = await start('Write a text file.');
    expect(hook.canInsertIntoActiveTurn).toBe(true);
    await toolReply(t, 1, call('file', 'create_file', txt('existing.txt', 'written once')));
    const applied = vi.fn();
    const text = '接下来只总结，不生成第二个文件。';
    expect(await hook.insertIntoActiveTurn(t.conversationId, 'supplement', text, applied)).toBe(true);
    expect(argsFor('desktop_dsh_steer')).toEqual([{ ...scope(t), messageId: 'supplement', text }]);
    expect(applied).not.toHaveBeenCalled();
    expect(messages.has('chat-user-steering-supplement')).toBe(false);
    const imageApplied = vi.fn();
    const image: PendingChatAttachment = { id: 'late-image', type: 'image', path: 'C:/fixture/late.png' };
    expect(await hook.insertIntoActiveTurn(t.conversationId, 'with-image', '以这张图为准。', imageApplied, [image])).toBe(true);
    expect(argsFor('desktop_dsh_steer')[1]).toMatchObject({
      ...scope(t), messageId: 'with-image', parts: expect.arrayContaining([
        { type: 'text', text: '以这张图为准。' },
        { type: 'image_url', image_url: { url: png, detail: 'low' } },
      ]),
    });
    await act(async () => {
      t.events.onmessage({ type: 'steering', ...scope(t), round: 2, ids: ['supplement', 'with-image'] });
      finish(t, 2, '这是摘要。');
      await done;
    });
    expect(applied).toHaveBeenCalledOnce();
    expect(imageApplied).toHaveBeenCalledOnce();
    expect(hook.messages.find(message => message.id === 'chat-user-steering-with-image')?.attachments).toMatchObject([image]);
    expect(messages.get('chat-user-steering-supplement')).toMatchObject({ conversationId: t.conversationId, content: text, role: 'user' });
    expect(hook.messages.filter(message => message.content === text)).toHaveLength(1);
    expect(argsFor('chat_create_file')).toHaveLength(1);
    expect(turns).toHaveLength(1);
    expect(ackIds()).toEqual([providerId(t, 1), providerId(t, 2)]);
  });

  it('shows the wallet-priced proposal in auto mode; declining does not submit or execute it', async () => {
    const { t, done } = await start('Prepare a layer split proposal.', [{ id: 'source', type: 'image', path: 'fixture.png' }]);
    const proposal = call('offer', 'create_layered_psd', { sourceId: 'source', prompt: 'Separate foreground.', fileName: 'fixture.psd' });
    await act(async () => { toolRound(t, 1, proposal); await vi.waitFor(() => expect([...toolRows.values()].some(c => c.status === 'awaiting-approval')).toBe(true)); });
    const pending = hook.pendingToolApproval!;
    expect(pending).toMatchObject({ toolName: 'create_layered_psd', status: 'awaiting-approval' });
    expect(JSON.parse(pending.resultJson!)).toMatchObject({ proposal: { sourceId: 'source', offer: { creditsPerRequest: '12' } } });
    expect(execute).not.toHaveBeenCalled();
    await act(async () => { await hook.resolveToolApproval(pending.id, false); await done; toolRound(t, 1, proposal); finish(t, 2, 'late'); });
    expect(toolRows.get(pending.id)?.status).toBe('declined');
    expect(persisted(t.conversationId)).toMatchObject([{ status: 'cancelled', toolCalls: [{ status: 'declined' }] }]);
    expect(hook.pendingToolApproval).toBeNull(); expect(execute).not.toHaveBeenCalled();
    expect(argsFor('submit_cloud_canvas_layer')).toHaveLength(0); expect(argsFor('chat_save_layered_psd')).toHaveLength(0);
    expect(argsFor('desktop_dsh_cancel')).toEqual([scope(t)]); expect(argsFor('desktop_dsh_tool_result')).toHaveLength(0);
    expect(ackIds()).toEqual([t.request.requestId]); expect(turns).toHaveLength(1);
  });

  it('does not replay a committed file when stopped with its native tool reply still outstanding', async () => {
    const { t, done } = await start('Write a text file.');
    const effect = call('once', 'create_file', txt('once.txt', 'one write'));
    replyGate = deferred<void>(); await toolReply(t, 1, effect);
    await act(async () => { await hook.stop(); await done; replyGate!.resolve(); toolRound(t, 1, effect); toolRound(t, 2, call('late', 'create_file', txt('late.txt', 'not allowed'))); finish(t, 3, 'late final'); });
    const [m] = persisted(t.conversationId); expect(m.status).toBe('cancelled'); expect(m.content).not.toContain('late final');
    const cards = m.toolCalls.flatMap(getGeneratedFilesFromToolCall); expect(cards).toHaveLength(1);
    const names = await fileNames(); expect(names).toHaveLength(1); expect(cards[0].path).toBe(join(directory, names[0]));
    expect(await readFile(cards[0].path, 'utf8')).toBe('one write');
    expect(execute).toHaveBeenCalledTimes(1); expect(argsFor('chat_create_file')).toHaveLength(1); expect(argsFor('desktop_dsh_tool_result')).toHaveLength(1);
    expect(argsFor('desktop_dsh_cancel')).toEqual([scope(t)]); expect(ackIds()).toEqual([t.request.requestId]); expect(turns).toHaveLength(1);
  });

  it('keeps interleaved turns, file cards and final answers scoped across a real conversation switch', async () => {
    const a = await start('Keep the first file in this conversation.');
    await act(async () => { await hook.newConversation('Second conversation'); });
    const b = await start('Keep the second file here.'); expect(a.t.conversationId).not.toBe(b.t.conversationId);
    const write = (name: string) => call('same-provider-call-id', 'create_file', txt(`${name}.txt`, name));
    await toolReply(b.t, 1, write('second')); await toolReply(a.t, 1, write('first'));
    const first = await complete(a, 2, 'First final.');
    expect(hook.activeConversationId).toBe(b.t.conversationId); expect(hook.messages.every(m => m.conversationId === b.t.conversationId)).toBe(true);
    const second = await complete(b, 2, 'Second final.'); expect(hook.messages.map(m => m.content)).toContain(second.content);
    for (const [m, name] of [[first, 'first'], [second, 'second']] as const) {
      const cards = m.toolCalls.flatMap(getGeneratedFilesFromToolCall); expect(cards.map(c => c.name)).toEqual([`${name}.txt`]);
      expect(cards[0].path).toBe(join(directory, `${cards[0].id}-${name}.txt`)); expect(await readFile(cards[0].path, 'utf8')).toBe(name);
    }
    await act(async () => { await hook.selectConversation(a.t.conversationId); });
    expect(hook.messages.filter(m => m.role === 'assistant').map(m => m.content)).toEqual(['First final.']);
    expect(argsFor('chat_create_file').map(a => (a.request as { conversationId: string }).conversationId)).toEqual([b.t.conversationId, a.t.conversationId]);
    expect(ackIds()).toEqual([providerId(b.t,1), providerId(a.t,1), providerId(a.t,2), providerId(b.t,2)]);
    expect(turns).toHaveLength(2);
  });

  it('also uses DSH for model analysis after a successful read-only public source receipt', async () => {
    const { t, done } = await start('请分析 https://example.org/cutover 的网页 HTML 源码。');
    const quote = '<main>';
    const explanation = '主内容使用语义标签。';
    const evidence = JSON.parse(String(t.request.messages[1].content));
    const excerpt = evidence.excerpts.find((part: { text: string }) => part.text.includes(quote));
    expect(excerpt).toBeDefined();
    await act(async () => {
      finish(t, 1, JSON.stringify({ findings: [{ id: excerpt.id, quote, explanation }] }));
      await done;
    });
    expect(argsFor('chat_read_public_page_source')).toEqual([{ url: 'https://example.org/cutover' }]);
    expect(legacy(), 'source analysis bypassed the new model transport').toEqual([]);
    expect(turns).toHaveLength(1); expect(turns[0].request.tools).toEqual([]);
    const [answer] = persisted(t.conversationId);
    expect(answer.status).toBe('completed');
    expect(answer.content).toContain(quote);
    expect(answer.content).toContain(explanation);
    expect(hook.messages.find(m => m.id === answer.id)?.content).toBe(answer.content);
    expect(ackIds()).toEqual([turns[0].request.requestId]); expect(execute).not.toHaveBeenCalled();
  });

  it('does not ACK a source-analysis receipt while the verified answer write is still blocked', async () => {
    const { t, done } = await start('请分析 https://example.org/cutover 的网页 HTML 源码。');
    storageGate = { matches: row => row.conversationId === t.conversationId && row.role === 'assistant' && row.content.includes('<main>'), entered: false, wait: deferred<void>() };
    await act(async () => { finish(t, 1, '{"findings":[]}'); await vi.waitFor(() => expect(storageGate!.entered).toBe(true)); });
    const acknowledgmentsBeforeWrite = [...ackIds()];
    await act(async () => { storageGate!.wait.resolve(); await done; });
    expect(persisted(t.conversationId)).toMatchObject([{ status: 'completed' }]);
    expect(ackIds()).toEqual([t.request.requestId]);
    expect(acknowledgmentsBeforeWrite, 'native wallet recovery must remain available until the assistant receipt is durable').toEqual([]);
  });

  it('loads the stored exchange before an attached follow-up after changing models', async () => {
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId!;
    const previous = [
      { id: 'prior-user', role: 'user' as const, content: '适配桌宠插件，并保留现有界面。' },
      { id: 'prior-assistant', role: 'assistant' as const, content: '完整适配需要透明原生窗口。' },
    ];
    previous.forEach((message, index) => messages.set(message.id, {
      ...message, conversationId, createdAt: index + 1, status: 'completed', attachments: [], toolCalls: [],
    }));
    await act(async () => { expect(await hook.setConversationModel('fixture-second')).toBe(true); });
    const turn = await start('按这张图继续，怎么改？', [{ id: 'followup-image', type: 'image', path: 'followup.png', mimeType: 'image/png' }]);
    expect(turn.t.conversationId).toBe(conversationId);
    expect(turn.t.request.messages).toEqual(expect.arrayContaining(previous.map(({ role, content }) => expect.objectContaining({ role, content }))));
    expect(JSON.stringify(turn.t.request.messages)).toContain('image_url');
    await act(async () => { finish(turn.t, 1, '继续处理该插件。'); expect(await turn.done).toBe(true); });
    expect(persisted(conversationId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: '继续处理该插件。', status: 'completed' }),
    ]));
  });

  it('compacts long desktop history before the next model request and keeps original messages', async () => {
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId!;
    for (let n = 1; n <= 38; n++) {
      const id = `long-history-${n}`;
      messages.set(id, { id, conversationId, role: n % 2 ? 'user' : 'assistant', content: `long-marker-${n}`,
        status: 'completed', createdAt: n, attachments: [], toolCalls: [] });
    }
    let done!: Promise<boolean>;
    await act(async () => {
      done = hook.sendMessage('继续根据刚才的决定工作。');
      await vi.waitFor(() => expect(turns).toHaveLength(1));
    });
    const [compact] = turns;
    expect(compact.request).toMatchObject({ usageContext: 'system_internal', tools: [] });
    expect(JSON.stringify(compact.request.messages)).toContain('long-marker-1');
    expect(JSON.stringify(compact.request.messages)).not.toContain('long-marker-38');
    const summary = '项目约定：保留图层结构。';
    await act(async () => {
      finish(compact, 1, summary);
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    expect(summaries.get(conversationId)?.summary).toBe(summary);
    const request = JSON.stringify(turns[1].request.messages);
    expect(request).toContain(summary);
    expect(request).toContain('long-marker-38');
    expect(request).not.toContain('long-marker-1"');
    expect(messages.get('long-history-1')?.content).toBe('long-marker-1');
    await act(async () => { finish(turns[1], 1, '继续处理。'); await done; });
  });

  it.each(['commit', 'fail'] as const)('keeps manual compact unacknowledged until its summary write succeeds (%s)', async outcome => {
    const conversationId = hook.activeConversationId!;
    for (let n = 1; n <= 6; n++) {
      const id = `entry-${n}`;
      messages.set(id, { id, conversationId, role: n % 2 ? 'user' : 'assistant', content: `history-marker-${n}`,
        status: 'completed', createdAt: n, attachments: [], toolCalls: [] });
    }
    summaryGate = deferred<void>();
    let done!: ReturnType<typeof hook.compactConversation>;
    await act(async () => {
      done = hook.compactConversation(conversationId);
      await vi.waitFor(() => expect(turns).toHaveLength(1));
    });
    const [t] = turns;
    expect(t.conversationId).toBe(conversationId);
    expect(t.request).toMatchObject({ usageContext: 'system_internal', tools: [] });
    const input = JSON.stringify(t.request.messages);
    expect(input).toContain('history-marker-1'); expect(input).toContain('history-marker-2');
    expect(input).not.toMatch(/history-marker-[3-6]/);
    const summary = 'The first pair discussed a local fixture.';
    await act(async () => {
      finish(t, 1, summary);
      await vi.waitFor(() => expect(argsFor('chat_upsert_summary')).toHaveLength(1));
    });
    expect(summaries.has(conversationId)).toBe(false);
    expect(ackIds()).toEqual([]);
    if (outcome === 'commit') {
      await act(async () => { summaryGate!.resolve(); expect(await done).toBe(true); });
      expect(summaries.get(conversationId)).toMatchObject({ conversationId, summary, throughMessageId: 'entry-2' });
      expect(ackIds()).toEqual([t.request.requestId]);
    } else {
      await act(async () => {
        summaryGate!.reject(new Error('fixture summary commit failed'));
        await expect(done).rejects.toThrow('fixture summary commit failed');
      });
      expect(summaries.has(conversationId)).toBe(false);
      expect(ackIds()).toEqual([]);
    }
    expect(turns).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
  });
});
