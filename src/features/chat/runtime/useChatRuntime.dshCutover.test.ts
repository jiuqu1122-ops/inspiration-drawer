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
import { writeChatRow } from './testSupport/chatRowWrites';
import { DEFAULT_DESIGN_MEMORY_SETTINGS } from '../../designMemory/types';
import { trackChatImageCache } from '../../generatedImageCache';
import { visibleTraceCalls } from '../components/ChatToolCallList';
import { DROWM_SKILL_ID, selectChatSkill } from '../skills/chatSkills';
import { useChatReasoning } from '../components/ChatReasoningPicker';
import { hasReasoningPreference, readChatModelBudget, reasoningPreference, saveReasoningPreference } from './chatReasoning';
import { rememberChatModel } from './chatModelSelection';
import { PLUGIN_DRAFT_REPAIR } from '../tools/chatPluginDraft';
import { getGeneratedFilesFromToolCall, type ChatConversation, type ChatMessage, type ChatSummary, type ChatToolCall, type PendingChatAttachment } from '../model/chatTypes';
import { listChatMessages, writeActiveChatConversationId } from '../storage/chatStorage';
import { setChatAccountScope } from '../storage/chatAccountScope';
import { ChatCloudVideoFailed } from '../tools/chatLocalVideo';
import { ChatImagePendingError } from '../tools/chatImageOutputOperation';
import { createInspirationChatToolExecutor } from '../tools/inspirationChatToolExecutor';
import { searchChatWeb } from '../tools/chatWebSearch';
import * as workspaceTools from '../tools/dshWorkspaceTools';
import * as mediaReadPreviews from '../storage/mediaReadPreviews';
import { enableDshCanvasPlugin } from '../tools/dshCanvasPlugins';
import type { ChatProviderResult, ChatProviderToolCall } from './chatStream';
import type { DshTurnRequest } from './dshTurnClient';
import { sendDesktopPluginMessage } from './desktopPluginChat';
import { useChatRuntime } from './useChatRuntime';
import { readResumeBinding, saveResumeBinding } from './chatAutoResume';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
import { reviewChatApproval } from './chatHarnessApproval';
import { defaultWorkspacePreferences, saveWorkspacePreferences } from './chatWorkspace';
import { DRAWER_PLUGIN_ADAPTATION_REQUEST, isDrawerPluginAdaptation } from '../tools/chatDrawerAdaptation';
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
type Turn = { conversationId: string; request: DshTurnRequest; initialTools?: string[]; events: { onmessage: (frame: unknown) => void }; native: ReturnType<typeof deferred<ChatProviderResult>> };
const scope = (t: Turn) => ({ conversationId: t.conversationId, requestId: t.request.requestId });
const providerId = (t: Turn, round: number) => round === 1 ? t.request.requestId : `${t.request.requestId}.dsh-r${round}`;
const call = (id: string, name: string, args: Record<string, unknown>): ChatProviderToolCall => ({ id, name, arguments: JSON.stringify(args) });
function roundFrame(t: Turn, round: number, toolCalls: ChatProviderToolCall[], content = '') {
  const result: ChatProviderResult = { requestId: providerId(t, round), content, toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop' };
  for (const tool of toolCalls) if (nativeObservationTools.has(tool.name)) {
    nativeObservationPending.set(nativeObservationKey(t.conversationId, round, tool.id), {
      conversationId: t.conversationId, round, tool, produced: false, taken: false,
    });
  }
  t.events.onmessage({ type: 'round', ...scope(t), round, result });
  return result;
}
function toolRound(t: Turn, round: number, tool: ChatProviderToolCall, content = '') {
  roundFrame(t, round, [tool], content);
  t.events.onmessage({ type: 'tool', ...scope(t), round, callId: tool.id, name: tool.name, arguments: tool.arguments });
}
function finish(t: Turn, round: number, answer: string) { t.native.resolve(roundFrame(t, round, [], answer)); }
const argsFor = (cmd: string) => ipc.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args!);
const ackIds = () => argsFor('agent_ack_wallet_task').map(args => args.requestId).filter(id => !String(id).startsWith('chat-intent-'));
const legacy = () => ipc.mock.calls.map(([name]) => name).filter(name => ['desktop_harness_chat', 'agent_openai_chat'].includes(name));
const turns: Turn[] = [], unexpected: string[] = [];
const nativeObservationTools = new Set(['document_render', 'inspect_cad', 'read_media', 'read_image']);
const nativeObservationKey = (conversationId: string, round: number, callId: string) => JSON.stringify([conversationId, round, callId]);
const nativeObservationPending = new Map<string, { conversationId: string; round: number; tool: ChatProviderToolCall; produced: boolean; taken: boolean }>();
const conversations = new Map<string, ChatConversation>(), messages = new Map<string, ChatMessage>(), toolRows = new Map<string, ChatToolCall>();
const persisted = (id: string) => [...messages.values()].filter(m => m.conversationId === id && m.role === 'assistant');
const txt = (name: string, content: string) => ({ file_path: name, content });
const nativeCalls = (name: string) => argsFor('desktop_harness_capability').filter(args => {
  const request = args.request as { operation?: string; name?: string };
  return request.operation === 'product_office_execute' && request.name === name;
});
let directory: string, root: Root | undefined, hook: ReturnType<typeof useChatRuntime>;
let replyGate: ReturnType<typeof deferred<void>> | undefined;
let summaryGate: ReturnType<typeof deferred<void>> | undefined;
let desktopIntent: ReturnType<typeof deferred<Turn>> | undefined;
let canvasTarget: string | undefined, workspacePath: string | null;
let mcpNames: string[];
let projectSkillCatalog: Array<{ name: string; description: string; provider: string }>;
let mcpTransportUnknown: boolean;
let mcpDiscoveryState: 'restricted' | 'configuration' | 'failed' | undefined;
let workspaceSandboxUnavailable: boolean | string;
let nativePermission: 'read_only' | 'workspace' | 'full';
let gifModelAvailable: boolean;
let nativeCommandResult: Record<string, unknown> | Promise<Record<string, unknown>> | Error | undefined;
let documentObservationAvailable: boolean;
let routeVision: boolean | undefined;
let webSearchAvailable: boolean;
const confirmFullPermission = vi.fn<(reason: string) => Promise<boolean>>();
let renderRuntime: (profile?: 'chat' | 'canvas', observePicker?: (state: ReturnType<typeof useChatReasoning>) => void) => Promise<void>;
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
let figmaManagerEnabled: boolean;
let projectHooksEnabled: boolean;
const projectHookTool = 'dsh_plugin__2222222222222222_project_check';
const preparedPlugins = new Map<string, { name: string; approved: boolean }>();
const forbiddenEffect = vi.fn(async () => { throw new Error('Unexpected product side effect'); });
const generateImage = vi.fn(async (): Promise<unknown> => forbiddenEffect());
const insertImage = vi.fn(async (_media: unknown, _origin: unknown): Promise<string | undefined> => undefined);
const workflow = { id: 'local-fixture', label: 'Cutover fixture', hint: '' };
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kfxkAAAAASUVORK5CYII=';
const renderedPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC';
const formaModelId = 'forma-fixture';
const formaSource = 'flange = box(4, 2, 0.4) | cut(cyl(0.5, 1))';
let previewAvailable = true, withRhinoBridge = false;
let artifactReadbackFailure = false;
const prepareRhino = vi.fn(async () => { throw new Error('Fixture Rhino document unavailable'); });
const actualCanvasNodes = new Map<string, { id: string; inputs: string[] }>();
const execute = vi.fn(createInspirationChatToolExecutor({
  listWorkflowDescriptors: () => [workflow], createFile: request => invoke('chat_create_file', { request }),
  executeExistingTool: async (name, _args, execution) => {
    if (name === 'app_get_context' && execution?.userRequest === '宿主只读交付核验') {
      return { canvas: { nodeCount: actualCanvasNodes.size, nodes: [...actualCanvasNodes.values()] } };
    }
    return forbiddenEffect();
  }, generateMedia: generateImage,
  searchWeb: searchChatWeb,
  psdImages: { read: forbiddenEffect, cacheImage: forbiddenEffect },
}));

beforeEach(async () => {
  setChatAccountScope('a'.repeat(64));
  directory = await mkdtemp(join(tmpdir(), 'drawer-dsh-cutover-'));
  actualCanvasNodes.clear();
  turns.length = unexpected.length = 0; conversations.clear(); messages.clear(); toolRows.clear();
  nativeObservationPending.clear();
  routeVision = undefined;
  summaries.clear(); root = undefined; summaryGate = undefined; replyGate = undefined; storageGate = undefined; desktopIntent = undefined;
  canvasTarget = undefined; workspacePath = null;
  nativePermission = 'workspace'; mcpNames = [];
  gifModelAvailable = false;
  mcpTransportUnknown = false;
  mcpDiscoveryState = undefined;
  projectSkillCatalog = [];
  previewAvailable = true; withRhinoBridge = false; prepareRhino.mockClear();
  artifactReadbackFailure = false;
  nativeCommandResult = undefined;
  documentObservationAvailable = true;
  const writtenFiles = new Map<string, string>();
  const modelSources = new Map<string, string[]>();
  webSearchAvailable = true;
  workspaceSandboxUnavailable = false; confirmFullPermission.mockReset().mockResolvedValue(false);
  pluginTestEnabled = false; projectHooksEnabled = false; preparedPlugins.clear();
  figmaManagerEnabled = false;
  searchResponses.length = 0;
  execute.mockClear(); forbiddenEffect.mockClear(); generateImage.mockClear(); insertImage.mockClear();
  workflow.hint = `receipt-${crypto.randomUUID()}`;
  ipc.mockReset().mockImplementation(async (cmd, args = {}) => {
    if (cmd === 'desktop_runtime_verify_artifact' && (String(args.reference).startsWith(directory) || args.reference === 'value.txt')) {
      const reference = String(args.reference);
      const path = /^(?:[a-z]:[\\/]|[\\/])/i.test(reference) ? reference : join(directory, reference);
      const bytes = new Uint8Array(await readFile(path));
      const observedRevision = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { reference: args.reference, observedRevision, exists: true, readable: !artifactReadbackFailure, format: args.format, parsed: true };
    }
    const verification = syntheticVerificationFixture(cmd, args);
    if (verification && cmd === 'desktop_runtime_context_budget') return { ...await verification, supportsVision: routeVision };
    if (verification) return verification;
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
          if (desktopIntent) desktopIntent.resolve(t);
          else queueMicrotask(() => finish(t, 1, 'specialized'));
          return t.native.promise;
        }
        turns.push(t);
        if (t.request.usageContext === 'chat') t.events.onmessage({ type: 'steering_ready', ...scope(t), round: 1 });
        return t.native.promise;
      }
      case 'desktop_dsh_tool_result': {
        nativeObservationPending.delete(nativeObservationKey(String(args.conversationId), Number(args.round), String(args.callId)));
        return replyGate?.promise;
      }
      case 'desktop_runtime_document_observation': {
        const rendered = [...nativeObservationPending.values()].find(pending => pending.conversationId === args.conversationId && pending.tool.id === args.callId);
        if (!rendered?.produced || rendered.taken) throw new Error('没有匹配的待处理 DSH 工具调用');
        rendered.taken = true;
        if (!documentObservationAvailable) throw new Error('Native rendered file observation unavailable');
        return [renderedPng];
      }
      case 'desktop_dsh_cancel': case 'desktop_dsh_steer': case 'agent_ack_wallet_task': return;
      case 'desktop_dsh_renderer_exit': return null;
      case 'desktop_harness_chat': case 'agent_openai_chat': throw new Error(`Legacy model path: ${cmd}`);
      case 'chat_upsert_conversation': {
        const row = structuredClone(args.conversation as ChatConversation); conversations.set(row.id, row); return row;
      }
      case 'chat_list_conversations': {
        const { conversationId } = args.options as { conversationId?: string };
        return [...conversations.values()].filter(row => conversationId ? row.id === conversationId : !row.archived);
      }
      case 'chat_conversation_count': return conversations.size;
      case 'chat_upsert_message': {
        const row = structuredClone(args.message as ChatMessage);
        if (storageGate?.matches(row)) { storageGate.entered = true; await storageGate.wait.promise; }
        if (args.replaceAssistant) {
          expect(messages.get(row.id)).toMatchObject({ role: 'assistant' });
          expect(row.status).toBe('streaming');
        }
        return writeChatRow(messages, cmd, { ...args, message: row }, { tools: toolRows });
      }
      case 'chat_list_messages': return { messages: [...messages.values()].filter(m => m.conversationId === (args.options as { conversationId: string }).conversationId).map(m => structuredClone(m)), hasMore: false };
      case 'chat_upsert_tool_call':
      case 'chat_upsert_attachment': return writeChatRow(messages, cmd, args, { tools: toolRows });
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
        if (args.tool === 'local_project' && input.operation === 'run' && input.command === '__fixture_timeout') {
          return { exitCode: null, timedOut: true, stdout: 'started', stderr: '' };
        }
        if (args.tool === 'local_project' && input.operation === 'run' && input.command === '__fixture_stopped') {
          return { exitCode: 1, timedOut: true, executionConfirmedStopped: true, stdout: 'started', stderr: '' };
        }
        if (args.tool === 'local_project' && input.operation === 'ssh' && input.command === '__fixture_lost_reply') throw new Error('DeepSeek Harness 响应超时');
        if (workspaceSandboxUnavailable && args.tool === 'local_project' && ['run','mkdir'].includes(input.operation)) {
          throw new Error(typeof workspaceSandboxUnavailable === 'string'
            ? workspaceSandboxUnavailable : 'DSH 没能启用 Windows 沙盒，命令未执行。');
        }
        if (args.tool === 'local_project' && input.command === 'Get-Content package.json' && nativePermission === 'full') return { exitCode: 0, stdout: '{}' };
        if (args.tool === 'local_project' && input.command === 'node render.mjs') return { exitCode: 0, stdout: 'launch.mp4' };
        if (args.tool === 'local_project' && input.command === 'dotnet publish notes') return {
          exitCode: 0, timedOut: false, stdout: 'Name    Length  FullName\r\nNotes.exe 71586537 C:\\work\\notes\\publish\\Notes.exe\r\n',
        };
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
        if (op === 'mcp_connect') return { name: 'figma', added: true, connected: true, toolCount: 3 };
        if (op === 'mcp_tools' || op === 'mcp_catalog_tools') {
          if (op === 'mcp_tools' && mcpDiscoveryState === 'failed') throw new Error('Native MCP discovery unavailable');
          if (op === 'mcp_tools' && mcpDiscoveryState) return { tools: [],
            restrictedToolCount: mcpDiscoveryState === 'restricted' ? 3 : 0,
            servers: mcpDiscoveryState === 'configuration' ? [{ name: 'blender', status: { state: 'failed' },
              diagnostic: { code: 'MCP_COMMAND_NOT_FOUND', message: 'Configured executable was not found' } }] : [] };
          return mcpNames.map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }));
        }
        if (op === 'web_fetch') {
          if ((args.request as { url: string }).url === 'https://example.org/slow') {
            throw 'NATIVE_EXECUTION_OUTCOME_UNKNOWN: 原生工具已派发，但没有取得可靠回执：Harness 扩展响应超时';
          }
          expect(args.request).toEqual({ operation: 'web_fetch', url: 'https://example.org/doc' });
          return { url: 'https://example.org/doc', statusCode: 200, text: 'Fetched example content', truncated: false };
        }
        if (op === 'mcp_call') {
          if ((args.request as { name: string }).name === 'mcp__studio__validate') return { isError: true, content: [{ type: 'text', text: 'Invalid part' }] };
          if (figmaManagerEnabled && (args.request as { name: string }).name === 'mcp__figma__whoami') return { connected: true };
          if ((args.request as { name: string }).name === 'mcp__studio__render') return {
            source: 'mcp', nativeTool: 'mcp__studio__render', imageCount: 3, transientMcpImages: [png, png, png], text: 'Three views',
          };
          if (mcpTransportUnknown) throw new Error('NATIVE_EXECUTION_OUTCOME_UNKNOWN: ' +
            ((args.request as {name:string}).name === 'mcp__keyshot__keyshot_status' ? 'MCP_TIMEOUT: REQUEST_TIMEOUT' : 'capability host closed'));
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
        if (figmaManagerEnabled) {
          if (op === 'plugin_tools') return [{ name: 'plugin_manager', description: 'Manage DSH plugins', offer: 'manager',
            parameters: { type: 'object', properties: { action: { type: 'string' }, target: { type: 'string' } }, required: ['action'] } }];
          if (op === 'plugin_prepare' || op === 'plugin_call') {
            expect(args.request).toMatchObject({ name: 'plugin_manager', offer: 'manager' });
            if (op === 'plugin_prepare') return { prepared: true };
            const { action, target } = (args.request as { args: { action: string; target?: string } }).args;
            if (action === 'list_bundles') return { bundles: [] };
            expect([action, target]).toEqual(['install_bundle', 'dsh-figma-mcp@1.0.0']);
            return { application: 'applied', drawerDiagnostic: '请到 DSH 设置完成 OAuth' };
          }
        }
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
        if (op === 'project_skill_catalog') return {
          tool: projectSkillCatalog.length ? { name: 'skill', description: 'Load a project skill',
            parameters: { type: 'object', properties: { name: { type: 'string' } } } } : null,
          skills: projectSkillCatalog, userSkills: [], complete: true, projectRevision: 'fixture-project',
        };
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
        if (op === 'product_office_catalog') return {
          accountId: 'a'.repeat(64), projectRevision: 'workspace-revision', tools: ['write', 'edit', 'read', 'run_command', 'load_workspace_dependencies', 'present', 'document_render','inspect_cad','read_media','import_attachment','read_image'].map(name => ({
            name, description: `Native ${name}`, provider: 'dsh-native', requiredLevel: ['read', 'load_workspace_dependencies', 'present', 'document_render','inspect_cad','read_media','read_image'].includes(name) ? 'read' : 'write',
            parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' }, command: { type: 'string' },
              files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } } },
          })),
        };
        if (op === 'product_office_execute') {
          const request = args.request as { name: string; round: number; callId: string; args: { input?: string; file_path?: string; content?: string; files?: { path: string }[] } };
          if (request.name === 'read' && request.args.file_path === 'output.log') {
            throw new Error(request.round === 1 ? 'cannot read "output.log": not found' : 'cannot read "output.log": invalid UTF-8 text');
          }
          if (request.name === 'read' && request.args.file_path === 'unavailable.txt') {
            throw new Error('NATIVE_EXECUTION_OUTCOME_UNKNOWN: IPC response lost');
          }
          if (nativeObservationTools.has(request.name)) {
            // Native authorizes the provider receipt's raw (round, callId, name, args), not the UI row ID.
            const pending = nativeObservationPending.get(nativeObservationKey(String(args.conversationId), request.round, request.callId));
            if (!pending || pending.tool.name !== request.name) throw new Error('没有匹配的待处理 DSH 工具调用');
            expect(request.args).toEqual(JSON.parse(pending.tool.arguments));
            pending.produced = true;
          }
          if (request.name === 'write') {
            const name = request.args.file_path!;
            if (!/^[a-z0-9-]+\.(?:txt|pyw?|svg|html)$/.test(name) || typeof request.args.content !== 'string') throw new Error('Unexpected Native write');
            const path = join(directory, `${args.conversationId}-${name}`);
            let before: string | null = null;
            if (writtenFiles.has(`${args.conversationId}:${name}`)) before = await readFile(path, 'utf8');
            await writeFile(path, request.args.content);
            writtenFiles.set(`${args.conversationId}:${name}`, path);
            return { path, operation: before === null ? 'create' : 'update', before, after: request.args.content };
          }
          if (request.name === 'present' && request.args.files?.[0]?.path === 'notes/publish/Notes.exe') {
            throw new Error('Office requires a regular file inside the bound project or this conversation’s deliverables.');
          }
          if (request.name === 'present') return { files: await Promise.all(request.args.files!.map(async file => {
            const path = writtenFiles.get(`${args.conversationId}:${file.path}`) || file.path;
            const name = file.path.split(/[\\/]/).pop()!;
            return { name, path, bytes: path.startsWith(directory) ? (await readFile(path)).length : 12 };
          })) };
          if (request.name === 'run_command') {
            if (nativeCommandResult instanceof Error) throw nativeCommandResult;
            return nativeCommandResult || { cwd: directory, kind: 'foreground', exitCode: 0, timedOut: false, aborted: false,
              stdout: { text: 'actual result', truncated: false }, stderr: { text: '', truncated: false } };
          }
          if (request.name === 'load_workspace_dependencies') return { python: 'C:/runtime/python.exe', pythonPackages: ['docx', 'pptx', 'openpyxl'] };
          if (request.name === 'import_attachment') return {path:join(directory,'imported.step'),attachmentId:'source',bytes:12,imported:true};
          if (request.name === 'read_image') return { sourceInput: request.args.file_path, operation: 'image_view', imageCount: 1,
            width: 1280, height: 720, sourcePath: 'C:/private/' + request.args.file_path, sourceSha256: 'f'.repeat(64) };
          if (['inspect_cad','read_media'].includes(request.name)) {
            const audio=request.args.input==='audio-source';
            return {sourceInput:request.args.input,operation:request.name==='inspect_cad'?'cad_inspect':'media_read',
              imageCount:audio?0:1,transcript:audio?'The actual native speech fixture.':undefined,
              files:audio?[]:[{path:'C:/fixture/native-cad-media.png',name:'native-cad-media.png',mediaType:'image/png'}]};
          }
          if (request.name === 'document_render') return { sourceInput: request.args.input, operation: 'render', imageCount: 1,
            images: [{ attachmentId: 'native-doc-page', mediaType: 'image/png', width: 1, height: 1, bytes: 64 }],
            files: [{ path: 'C:/fixture/native-doc-page.png', name: 'native-doc-page.png', mediaType: 'image/png', attachmentId: 'native-doc-page', bytes: 64 }] };
          throw new Error(`Unexpected Native file tool: ${request.name}`);
        }
        unexpected.push(op); throw new Error(`Unexpected capability: ${op}`);
      }
      case 'design_memory_get_settings': return structuredClone(DEFAULT_DESIGN_MEMORY_SETTINGS);
      case 'github_skills_request': return [];
      case 'cloud_canvas_layer_catalog': return { split: [{ creditsPerRequest: '12', creditsPerOutputImage: '3', maxOutputImages: 4 }] };
      case 'chat_create_file': throw new Error('Desktop must use alpha.4 Native file tools');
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
  function Probe({ profile, observePicker }: { profile: 'chat' | 'canvas'; observePicker?: Parameters<typeof renderRuntime>[1] }) {
    hook = useChatRuntime({ model: 'fixture', approvalMode: 'auto', executeTool: execute, resolveAttachmentUrl: async () => png,
      imageModelOptions: gifModelAvailable ? [{ value: 'motion', outputFormats: ['gif'] }] : undefined,
      prepareCanvasRhinoTurn: withRhinoBridge || desktopIntent ? prepareRhino : undefined,
      ...(desktopIntent && { conversationScope: 'desktop', rhinoCanvasId: 'default' }),
      productProfile: profile, resumeVisible: true, webSearchAvailable, getActiveCanvasId: () => canvasTarget, onGeneratedMediaReady: async (media, origin) => {
        const nodeId = await insertImage(media, origin); if (nodeId) actualCanvasNodes.set(nodeId, { id: nodeId, inputs: [] }); return nodeId;
      }, confirmFullPermission });
    const picker = useChatReasoning(observePicker ? hook.activeConversationId : undefined, 'fixture', false);
    observePicker?.(picker);
    return null;
  }
  root = createRoot(container as unknown as HTMLElement);
  renderRuntime = async (profile = 'canvas', observePicker) => {
    await act(async () => { root!.render(createElement(Probe, { profile, observePicker })); });
  };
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
  } finally { setChatAccountScope(null); vi.unstubAllGlobals(); }
});

async function start(text: string, attachments: PendingChatAttachment[] = []) {
  const index = turns.length; let done!: Promise<boolean>;
  await act(async () => { done = hook.sendMessage(text, attachments); await vi.waitFor(() => expect(turns.length).toBe(index + 1)); });
  return { t: turns[index], done };
}
async function toolReply(t: Turn, round: number, tool: ChatProviderToolCall, isError = false, content = '') {
  const matching = () => argsFor('desktop_dsh_tool_result').filter(r => r.requestId === t.request.requestId && r.callId === tool.id);
  await act(async () => {
    toolRound(t, round, tool, content);
    await vi.waitFor(() => expect(matching().length || [...toolRows.values()].some(row =>
      row.toolName === tool.name && row.status === 'awaiting-approval')).toBeTruthy());
  });
  const pending = hook.pendingToolApproval;
  if (pending && ['generate_image', 'edit_image', 'generate_video'].includes(tool.name)) {
    expect(pending.toolName).toBe(tool.name);
    await act(async () => { await hook.resolveToolApproval(pending.id, await reviewChatApproval(t.conversationId, pending, true)); });
  }
  await vi.waitFor(() => expect(matching()).toHaveLength(1));
  const [reply] = matching(); expect(reply).toMatchObject({ ...scope(t), round, callId: tool.id, isError });
  return reply.output;
}
async function diagnose(turn: Awaited<ReturnType<typeof start>>, trigger: () => void, answer = '本次没有收到可靠结果，先核对现场。') {
  const before = turns.length;
  await act(async () => {
    trigger();
    await vi.waitFor(() => expect(turns.length).toBe(before + 1), { timeout: 3500 });
    const recovery = turns[before];
    expect(recovery.request.requestId).not.toBe(turn.t.request.requestId);
    expect(recovery.request.tools.every(t => ['local_project', 'desktop_control'].includes(String((t.function as {name:string}).name)))).toBe(true);
    finish(recovery, 1, answer);
    await turn.done;
  });
  expect(persisted(turn.t.conversationId)[0].content).toContain(answer);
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
  async function submitWhileClassifying(text = '如何整理 Blender 设计稿？') {
    const gate = deferred<Turn>();
    desktopIntent = gate;
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId;
    const accepted = vi.fn();
    let done!: Promise<boolean>;
    await act(async () => {
      done = hook.sendMessage(text, [], undefined, accepted);
      await gate.promise;
    });
    const intent = await gate.promise;
    // The visible draft must not reappear in the classifier's history.
    expect(JSON.stringify(intent.request.messages).split(text)).toHaveLength(2);
    expect(hook.busy).toBe(true);
    expect(hook.isConversationStoppable(conversationId)).toBe(true);
    expect(hook.messages).toMatchObject([
      { conversationId, role: 'user', content: text, status: 'completed' },
      { conversationId, role: 'assistant', status: 'streaming' },
    ]);
    // The route may still require a separate document conversation.
    expect(messages.size).toBe(0);
    expect(accepted).not.toHaveBeenCalled();
    expect(turns).toHaveLength(0);
    return { conversationId, text, intent, done, accepted };
  }

  it('shows the submitted pair during desktop classification, restores it after switching, and saves it once', async () => {
    const { conversationId, text, intent, done, accepted } = await submitWhileClassifying();
    const previewIds = hook.messages.map(message => message.id);
    await act(async () => { await hook.newConversation(); });
    expect(hook.activeConversationId).not.toBe(conversationId);
    expect(hook.messages).toHaveLength(0);
    await act(async () => { await hook.selectConversation(conversationId); });
    expect(hook.messages.map(message => message.id)).toEqual(previewIds);
    expect(hook.messages[1].status).toBe('streaming');
    await act(async () => {
      finish(intent, 1, 'general');
      await vi.waitFor(() => expect(turns).toHaveLength(1));
    });
    expect(hook.messages).toHaveLength(2);
    expect(accepted).toHaveBeenCalledExactlyOnceWith({ conversationId, assistantMessageId: hook.messages[1].id });
    expect(turns[0].conversationId).toBe(conversationId);
    await complete({ t: turns[0], done }, 1, '按项目和版本归档。');
    expect(accepted).toHaveBeenCalledTimes(1);
    expect([...messages.values()]).toMatchObject([
      { conversationId, role: 'user', content: text },
      { conversationId, role: 'assistant', status: 'completed' },
    ]);
    expect(hook.messages.map(message => message.id)).toEqual([...messages.keys()]);
    expect(hook.busy).toBe(false);
  });

  it('keeps one durable pair and preserves discovery when desktop classification is unavailable', async () => {
    const { conversationId, text, intent, done, accepted } = await submitWhileClassifying();
    await act(async () => {
      intent.native.reject(new Error('HTTP 503 fixture offline'));
      await vi.waitFor(() => expect(turns).toHaveLength(1), { timeout: 3500 });
    });
    expect(turns[0].request.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'search_tools' }) }));
    expect(JSON.stringify(turns[0].request.messages)).toContain(text);
    const answer = '建议按项目和版本归档。';
    await complete({ t: turns[0], done }, 1, answer);
    expect([...messages.values()]).toMatchObject([
      { conversationId, role: 'user', content: text, status: 'completed' },
      { conversationId, role: 'assistant', content: answer, status: 'completed' },
    ]);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(hook.busy).toBe(false);
    expect(prepareRhino).not.toHaveBeenCalled();
  });

  it('settles one visible and durable pair when desktop classification is cancelled', async () => {
    const { conversationId, text, intent, done } = await submitWhileClassifying();
    await act(async () => {
      await hook.stop();
      intent.native.reject(new Error('Agent 请求已取消'));
      await done;
    });
    expect(hook.messages).toMatchObject([
      { conversationId, role: 'user', content: text, status: 'completed' },
      { conversationId, role: 'assistant', status: 'cancelled', content: expect.stringMatching(/\S/) },
    ]);
    expect([...messages.values()]).toMatchObject(hook.messages.map(({ id, role, status, content }) => ({ id, role, status, content })));
    expect(hook.busy).toBe(false);
    expect(hook.isConversationStoppable(conversationId)).toBe(false);
    expect(turns).toHaveLength(0);
    expect(prepareRhino).not.toHaveBeenCalled();
  });

  it('keeps the desktop classification preview stable and ignores a late Rhino decision after stop', async () => {
    const { conversationId, intent, done } = await submitWhileClassifying('用犀牛给我做一只带转轴的盒子');
    const previewIds = hook.messages.map(message => message.id);
    const second = deferred<Turn>();
    desktopIntent = second;
    await act(async () => {
      finish(intent, 1, 'cad');
      await second.promise;
    });
    const target = await second.promise;
    expect(hook.messages.map(message => message.id)).toEqual(previewIds);
    expect(messages.size).toBe(0);
    await act(async () => {
      await hook.stop();
      finish(target, 1, 'draft');
      await done;
    });
    expect(hook.messages.map(message => message.id)).toEqual([...messages.keys()]);
    expect(persisted(conversationId)).toMatchObject([{ status: 'cancelled' }]);
    expect(hook.busy).toBe(false);
    expect(turns).toHaveLength(0);
    expect(prepareRhino).not.toHaveBeenCalled();
  });

  it('applies the last selected model to new chats without rewriting earlier conversations', async () => {
    await renderRuntime('chat');
    const first = hook.activeConversationId;
    rememberChatModel('second-model');
    await act(async () => { await hook.newConversation(); });
    expect(hook.activeConversation?.model).toBe('second-model');
    await act(async () => { await hook.selectConversation(first); });
    expect(hook.activeConversation?.model).toBe('fixture');
  });

  it.each(['recover', 'cancel', 'cancel-in-flight'] as const)('keeps the same chat turn while model metadata is offline (%s)', async mode => {
    await renderRuntime('chat');
    const id = hook.activeConversationId;
    const previous = ipc.getMockImplementation()!;
    const inflight = deferred<void>();
    let reads = 0;
    ipc.mockImplementation(async (command, args) => {
      if (command === 'desktop_runtime_context_budget') {
        if (++reads === 1) throw 'MODEL_CONTEXT_UNAVAILABLE: 模型容量查询暂时不可用；未提交模型请求';
        if (mode === 'cancel-in-flight') await inflight.promise;
      }
      return previous(command, args);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let done!: Promise<boolean>;
      await act(async () => { done = hook.sendMessage('请解释一下颜色。', []); });
      const originalId = hook.messages.slice(-1)[0]?.id;
      expect(originalId).toBeTruthy();
      expect(hook.reconnectLabels.get(originalId!)).toContain('重新连接');
      expect(hook.busy && hook.stoppable).toBe(true);
      expect(turns).toHaveLength(0);
      if (mode === 'cancel') {
        await act(async () => { await hook.stop(); await done; await vi.advanceTimersByTimeAsync(30_000); });
        expect(turns).toHaveLength(0);
        expect(reads).toBe(1);
      } else {
        await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
        expect(reads).toBe(1);
        expect(turns).toHaveLength(0);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(reads).toBe(2);
        if (mode === 'cancel-in-flight') {
          await act(async () => { await hook.stop(); await done; });
          await act(async () => { inflight.resolve(); await vi.advanceTimersByTimeAsync(30_000); });
          expect(turns).toHaveLength(0);
        } else {
          await act(async () => { await vi.waitFor(() => expect(turns).toHaveLength(1)); });
          expect(turns[0].conversationId).toBe(id);
          await complete({ t: turns[0], done }, 1, '光的颜色。');
          expect(turns).toHaveLength(1);
        }
        expect(reads).toBe(2);
      }
      expect(persisted(id)).toMatchObject([{ id: originalId, status: mode === 'recover' ? 'completed' : 'cancelled' }]);
      expect(hook.reconnectLabels.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['fixture', 'next-model'])('keeps the submitted effort while a later choice for %s arrives during budget validation', async nextModel => {
    await renderRuntime('chat');
    const id = hook.activeConversationId;
    const initial = { ...await readChatModelBudget(id, 'fixture', true), supportedReasoningEfforts: ['high', 'ultra'] };
    const next = { ...initial, model: nextModel, canonicalModelId: nextModel };
    saveReasoningPreference(id, initial, 'high');
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd !== 'desktop_runtime_context_budget') return previous(cmd, args);
      saveReasoningPreference(id, next, 'ultra');
      return initial;
    });
    const submitted = await start('帮我检查这段说明。');
    expect(submitted.t.request.reasoningEffort).toBe('high');
    expect(reasoningPreference(id, next)).toBe('ultra');
    await complete(submitted, 1, '已检查。');
  });

  it.each(['ultra', 'none'])('propagates explicit reasoning %s to the native turn and forgets revoked choices', async effort => {
    await renderRuntime('chat');
    const previous = ipc.getMockImplementation()!;
    let enabled = ['none', 'high', 'ultra'];
    ipc.mockImplementation(async (cmd, args) => {
      const result = await previous(cmd, args);
      return cmd === 'desktop_runtime_context_budget' ? { ...result as object, supportedReasoningEfforts: enabled } : result;
    });
    const id = hook.activeConversationId!;
    saveReasoningPreference(id, await readChatModelBudget(id, 'fixture', true), effort);
    let picker: ReturnType<typeof useChatReasoning>;
    await renderRuntime('chat', state => { picker = state; });
    expect(picker?.value).toBe(effort);
    const selected = await start('用一句话介绍这项功能。');
    expect(selected.t.request.reasoningEffort).toBe(effort);
    await complete(selected, 1, '功能介绍。');
    enabled = ['high'];
    const revoked = await start('用一句话再说明一下。');
    expect(revoked.t.request).not.toHaveProperty('reasoningEffort');
    expect(hasReasoningPreference(id)).toBe(false);
    expect(picker?.label).toBe('自动');
    expect(picker?.budget.supportedReasoningEfforts).toEqual(['high']);
    expect(argsFor('desktop_runtime_context_budget').slice(-2)).toEqual([
      { conversationId: id, model: 'fixture', refresh: true }, { conversationId: id, model: 'fixture', refresh: true },
    ]);
    await act(async () => { finish(revoked.t, 1, '已说明。'); await revoked.done; });
  });

  it('sends the canvas chat picker choice to DSH and omits it again on automatic', async () => {
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      const result = await previous(cmd, args);
      return cmd === 'desktop_runtime_context_budget' ? { ...result as object, supportedReasoningEfforts: ['high', 'ultra'] } : result;
    });
    let picker: ReturnType<typeof useChatReasoning>;
    await renderRuntime('canvas', state => { picker = state; });
    expect(picker?.label).toBe('自动');
    await act(async () => { picker!.onChange('ultra'); });
    const selected = await start('请解释一下画布上的内容。');
    expect(selected.t.request).toMatchObject({ usageContext: 'chat', model: 'fixture', reasoningEffort: 'ultra' });
    await complete(selected, 1, '已说明。');
    await act(async () => { picker!.onChange(''); });
    const automatic = await start('继续说明。');
    expect(automatic.t.request).not.toHaveProperty('reasoningEffort');
    await act(async () => { finish(automatic.t, 1, '已补充。'); await automatic.done; });
    expect(persisted(automatic.t.conversationId)[1]).toMatchObject({ content: '已补充。', status: 'completed' });
  });

  it.each(['saved', 'storage-failed', 'audio'] as const)('keeps optional Native media preview %s separate from the model receipt', async mode => {
    await renderRuntime('chat');
    const save = vi.spyOn(mediaReadPreviews, 'saveMediaReadPreviews');
    if (mode === 'storage-failed') save.mockRejectedValueOnce(new Error('fixture preview storage unavailable'));
    else save.mockResolvedValueOnce({ version: 1, indices: [0] });
    try {
      const turn = await start('读取真实媒体内容。');
      const output = await toolReply(turn.t, 1, call('media-preview', 'read_media', { input: mode === 'audio' ? 'audio-source' : 'video-source' }));
      const assistant = persisted(turn.t.conversationId)[0];
      const row = assistant.toolCalls.find(call => call.toolName === 'read_media')!;
      expect(row.status).toBe('completed');
      expect(output).not.toHaveProperty('mediaReadPreview');
      if (mode === 'audio') {
        expect(save).not.toHaveBeenCalled();
        expect(output).toMatchObject({ transcript: 'The actual native speech fixture.', imageCount: 0 });
      } else {
        expect(save).toHaveBeenCalledExactlyOnceWith(assistant.id, row.id, [renderedPng], turn.t.conversationId, 'read_media');
        expect(argsFor('desktop_dsh_tool_result')[0].observationImages).toEqual([renderedPng]);
      }
      if (mode === 'saved') expect(JSON.parse(row.resultJson!)).toMatchObject({ mediaReadPreview: { version: 1, indices: [0] } });
      else expect(JSON.parse(row.resultJson!)).not.toHaveProperty('mediaReadPreview');
      await complete(turn, 2, '已根据实际媒体观察整理内容。');
      expect(nativeCalls('read_media')).toHaveLength(1); expect(turns).toHaveLength(1);
    } finally { save.mockRestore(); }
  });

  it.each(['chat', 'canvas'] as const)('preserves public media intent and findings before the corresponding tool round in %s', async profile => {
    await renderRuntime(profile);
    if (profile === 'canvas') {
      workspacePath = 'C:/fixture'; canvasTarget = 'stage-media'; enableDshCanvasPlugin(canvasTarget, 'dsh-office');
    }
    const turn = await start('看看这个视频讲了什么。');
    await toolReply(turn.t, 1, call('read-video-first', 'read_media', { input: 'video-source' }), false,
      '我先读取音轨和关键画面，再概括视频内容。');
    await toolReply(turn.t, 2, call('read-video-check', 'read_media', { input: 'video-source', startSeconds: 60 }), false,
      '找到原因，接下来修复。');
    const assistant = persisted(turn.t.conversationId)[0];
    const phases = assistant.thinkingSteps!.filter(step => step.type === 'progress');
    expect(phases.map(step => step.detail)).toEqual(['我先读取音轨和关键画面，再概括视频内容。', '找到原因，接下来修复。']);
    expect(phases[0].id).not.toBe(phases[1].id);
    for (const [index, phase] of phases.entries()) expect(phase.startedAt!).toBeLessThanOrEqual(assistant.toolCalls[index].createdAt);
    expect(assistant.content).toBe('');
    await complete(turn, 3, '已根据实际音轨和抽取画面整理内容。');
    expect(nativeCalls('read_media')).toHaveLength(2);
    expect(turns).toHaveLength(1);
  });

  it('keeps an Office action prelude without exposing unverified file delivery or artifact source', async () => {
    await renderRuntime('chat');
    const turn = await start('编写一个报告页面。');
    const prelude = '先编写报告页面。\n已生成[完整报告](sandbox:/mnt/data/report.html)。\n'
      + '```html\n<h1>UNVERIFIED_FINAL_PAGE</h1>\n```\n找到原因，接下来修复。';
    await toolReply(turn.t, 1, call('write-stage', 'write', txt('report.txt', '<h1>Actual native file</h1>')), false, prelude);
    const assistant = persisted(turn.t.conversationId)[0];
    const phases = assistant.thinkingSteps!.filter(step => step.type === 'progress');
    expect(phases).toMatchObject([{ detail: '先编写报告页面。\n找到原因，接下来修复。' }]);
    expect(assistant.content).toBe('');
    expect(JSON.stringify(phases)).not.toMatch(/sandbox:|完整报告|UNVERIFIED_FINAL_PAGE|已生成/);
    await act(async () => { await hook.stop(); turn.t.native.reject(new Error('Agent 请求已取消')); await turn.done; });
    expect(persisted(turn.t.conversationId)[0].thinkingSteps?.filter(step => step.type === 'progress')).toEqual(phases);
    expect(turns).toHaveLength(1);
  });

  it('delivers a confirmed ordinary workspace write without a second host probe or a forced present', async () => {
    await renderRuntime('chat');
    const turn = await start('帮我做一个 Windows 桌面便签程序。');
    artifactReadbackFailure = true;
    await toolReply(turn.t, 1, call('write-app', 'write', txt('notes.pyw', 'print(42)')));
    await complete(turn, 2, '程序源码已写入 notes.pyw。');
    expect(argsFor('desktop_runtime_verify_artifact')).toHaveLength(0);
    expect(nativeCalls('write')).toHaveLength(1);
    expect(await fileNames()).toEqual([expect.stringMatching(/-notes\.pyw$/)]);
  });

  it.each([false, true])('accepts desktop 3DM + PNG snapshots independently of the earlier preview attempt (rejected %s)', async rejected => {
    routeVision = true;
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      const request = args?.request as { name?: string } | undefined;
      if (cmd === 'desktop_harness_capability' && request?.name === 'read_image') throw new Error('图片未通过工作区路径校验。');
      return previous(cmd, args);
    });
    await renderRuntime('chat');
    const turn = await start(rejected ? '帮我再核对刚才的模型文件。' : '用犀牛复刻模型，交付 NURBS 曲面和预览图。');
    const files = [{ path: 'C:/workspace/NURBS_Panel.3dm' }, { path: 'C:/workspace/preview.png' }];
    let round = 1;
    if (rejected) await toolReply(turn.t, round++, call('inspect-previous', 'read_image', { file_path: files[1].path }), true);
    await toolReply(turn.t, round++, call('publish', 'present', { files }));
    const message = await complete(turn, round, '模型和预览文件已交付。');
    if (rejected) expect(message.toolCalls.find(item => item.toolName === 'read_image')?.status).toBe('error');
    expect(message.toolCalls.flatMap(getGeneratedFilesFromToolCall).map(file => file.format)).toEqual(['3dm', 'png']);
    for (const file of files) {
      const probes = argsFor('desktop_runtime_verify_artifact').filter(row => row.reference === file.path);
      expect(probes.length).toBeGreaterThanOrEqual(2);
      expect(probes[probes.length - 1]).toMatchObject({ kind: 'file', expectedRevision: expect.any(String) });
    }
  });

  it.each([
    ['passed', '已生成图片。'],
    ['invalid', '原图解码失败'],
    ['missing', '未找到图片原文件'],
    ['changed', '图片路径或内容在核验期间发生变化'],
    ['limit', '超出本机解码核验上限'],
    ['unsupported', '不支持该图片格式'],
    ['no-receipt', '未能取得原图的完整核验结果'],
  ])('checks the saved image, never the preview, without a second generation (%s)', async (scenario, reason) => {
    const path = 'C:/素材库/生成结果/chat-image-01.png';
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd !== 'desktop_runtime_verify_artifact') return previous(cmd, args);
      expect(args?.reference).toBe(path);
      const probe = await syntheticVerificationFixture(cmd, args);
      if (!probe || scenario === 'no-receipt') return undefined;
      if (scenario === 'missing') return { ...probe, exists: false, readable: false, observedRevision: 'missing' };
      if (scenario === 'changed' && args?.expectedRevision) return { ...probe, observedRevision: 'changed' };
      if (scenario === 'invalid') return { ...probe, decodable: false };
      if (scenario === 'limit' || scenario === 'unsupported') return { ...probe, decodable: null,
        imageProbeCode: scenario === 'limit' ? 'IMAGE_DECODE_LIMIT' : 'IMAGE_DECODER_UNSUPPORTED' };
      return probe;
    });
    generateImage.mockResolvedValueOnce({ media: [{ id: 'a', assetId: 'a', type: 'image', path,
      url: 'https://example.test/preview', thumbnail: 'C:/素材库/thumbs/01.jpg' }] });
    await renderRuntime('chat');
    const turn = await start('生成一张女孩的图片');
    await toolReply(turn.t, 1, call('image', 'generate_image', { prompt: '人物插画' }));
    await act(async () => { finish(turn.t, 2, '已生成图片。'); await turn.done; });
    const [assistant] = persisted(turn.t.conversationId);
    expect(assistant.status).toBe(scenario === 'passed' ? 'completed' : 'error');
    expect(assistant.content).toContain(reason);
    expect(assistant.content).toContain('已生成图片。');
    expect(assistant.toolCalls).toMatchObject([{ toolName: 'generate_image', status: 'completed' }]);
    const probes = argsFor('desktop_runtime_verify_artifact');
    expect(probes.length).toBeGreaterThanOrEqual(2);
    expect(probes.every(row => row.reference === path && row.kind === 'image')).toBe(true);
    expect(generateImage).toHaveBeenCalledTimes(1);
    expect(turns).toHaveLength(1);
  });

  it.each(['drawer', 'pending'])('verifies the matching saved original for a remote image receipt (%s)', async source => {
    const path = 'C:/素材库/生成结果/海报.png';
    const url = 'https://api.unmind.art/v1/ai/image-results/generated.png';
    const id = 'generated-asset';
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd === 'get_asset_by_id' && args?.id === id) return { id, type: 'image', path };
      return previous(cmd, args);
    });
    let ready!: (path: string) => void;
    const cache = new Promise<string>(resolve => { ready = resolve; });
    if (source === 'pending') trackChatImageCache(id, url, cache);
    generateImage.mockResolvedValueOnce({ media: [{ id, assetId: id, type: 'image', url, thumbnail: 'thumb.jpg' }] });
    await renderRuntime('chat');
    const turn = await start('生成一张海报');
    const reply = toolReply(turn.t, 1, call('image', 'generate_image', { prompt: '海报' }));
    if (source === 'pending') {
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'completed' && row.resultJson?.includes(url))).toBe(true));
      expect(argsFor('desktop_runtime_verify_artifact')).toHaveLength(0);
      ready(path);
    }
    await reply;
    const assistant = await complete(turn, 2, '已生成海报。');
    expect(JSON.parse(assistant.toolCalls[0].resultJson!)).toMatchObject({ media: [{ path, url, assetId: id }] });
    const probes = argsFor('desktop_runtime_verify_artifact');
    expect(probes.length).toBeGreaterThanOrEqual(2);
    expect(probes.every(row => row.reference === path && row.kind === 'image')).toBe(true);
    expect(argsFor('get_asset_by_id')).toHaveLength(source === 'pending' ? 0 : 1);
    expect(generateImage).toHaveBeenCalledTimes(1);
    expect(turns).toHaveLength(1);
  });

  it.each(['answer', 'inspect', 'retry'])('keeps a cloud-only generation available while waiting for a local copy (%s)', async mode => {
    routeVision = true;
    const url = 'https://api.unmind.art/v1/ai/image-results/cloud-portrait.png';
    const id = 'cloud-portrait';
    const path = 'C:/cache/portrait.png';
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd === 'get_asset_by_id' && args?.id === id) return { id, type: 'image', sourceUrl: url };
      return previous(cmd, args);
    });
    generateImage.mockResolvedValueOnce({ media: [{ id, assetId: id, type: 'image', url }] });
    await renderRuntime('chat');
    const turn = await start('生成一张人物海报。');
    // No local path after the 1.5s drawer lookup. The original receipt must
    // still reach the model and must never be treated as a filesystem path.
    await act(async () => {
      toolRound(turn.t, 1, call('image', 'generate_image', { prompt: '人物海报' }));
      await vi.waitFor(() => expect(argsFor('desktop_dsh_tool_result')).toMatchObject([
        { callId: 'image', isError: false },
      ]), { timeout: 3500 });
    });
    expect(argsFor('desktop_runtime_verify_artifact')).toHaveLength(0);
    if (mode === 'retry') {
      const failed = deferred<string>();
      trackChatImageCache(id, url, failed.promise);
      const first = toolReply(turn.t, 2, call('review-first', 'read_image', { file_path: id }));
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.toolName === 'read_image')).toBe(true));
      failed.resolve('');
      expect(await first).toMatchObject({ kind: 'image_download_unavailable', imageCount: 0, retryable: true });
    }
    if (mode !== 'answer') {
      const transfer = deferred<string>();
      trackChatImageCache(id, url, transfer.promise);
      const reading = toolReply(turn.t, mode === 'retry' ? 3 : 2, call('review', 'read_image', { file_path: id }));
      await vi.waitFor(() => expect([...toolRows.values()].filter(row => row.toolName === 'read_image')).toHaveLength(mode === 'retry' ? 2 : 1));
      transfer.resolve(path);
      await reading;
    }
    const answer = '主色用了靛蓝，人物居中，标题留在左上角。';
    const assistant = await complete(turn, mode === 'retry' ? 4 : mode === 'inspect' ? 3 : 2, answer);
    expect(assistant.content).toBe(answer);
    expect(assistant.status).toBe('completed');
    const stored = JSON.parse(assistant.toolCalls[0].resultJson!).media[0];
    expect(stored.url).toBe(url);
    expect(stored.path).toBe(mode !== 'answer' ? path : undefined);
    expect(argsFor('desktop_runtime_verify_artifact').every(row => row.reference === path)).toBe(true);
    if (mode !== 'answer') expect(argsFor('desktop_runtime_verify_artifact').length).toBeGreaterThanOrEqual(2);
    expect(generateImage).toHaveBeenCalledTimes(1);
    expect(argsFor('cache_web_image')).toHaveLength(0);
  });

  it('keeps the image subtotal and the model total on the same saved reply', async () => {
    generateImage.mockImplementationOnce(async (...args: unknown[]) => {
      const context = args[2] as import('../model/chatTypes').ChatToolExecutionContext;
      context.onImageCharge!('image-receipt', '20.000000');
      context.onImageCharge!('image-receipt', '20.000000');
      return { media: [{ id: 'a', type: 'image', path: 'C:/cache/1.png' }] };
    });
    await renderRuntime('chat');
    const { t, done } = await start('生成一张海报');
    await toolReply(t, 1, call('image', 'generate_image', { prompt: '海报' }));
    expect(hook.usage).toMatchObject({ settledCredits: '20', imageCredits: '20' });
    const result = { requestId: providerId(t, 2), content: '已生成海报。', toolCalls: [], finishReason: 'stop',
      usage: { input_tokens: 120, output_tokens: 9, walletCharge: { requestId: 'ledger', credits: '35.5968' } } };
    await act(async () => {
      t.events.onmessage({ type: 'round', ...scope(t), round: 2, result });
      t.native.resolve(result);
      await done;
    });
    expect(persisted(t.conversationId)[0].usage).toMatchObject({ settledCredits: '55.5968', imageCredits: '20', inputTokens: 120,
      imageCharges: { 'image-receipt': '20.000000' }, charges: { ledger: '35.5968' } });
  });

  it('retains valid images when another original is invalid, with no automatic paid replay', async () => {
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd !== 'desktop_runtime_verify_artifact') return previous(cmd, args);
      return { ...await syntheticVerificationFixture(cmd, args), decodable: args?.reference === 'C:/cache/1.png' };
    });
    for (const id of ['1', '2']) generateImage.mockResolvedValueOnce({
      media: [{ id, type: 'image', path: 'C:/cache/' + id + '.png', thumbnail: 'C:/thumbs/' + id + '.jpg' }],
    });
    await renderRuntime('chat');
    const turn = await start('生成两张海报');
    await toolReply(turn.t, 1, call('image', 'generate_image', { prompt: '海报', count: 2 }));
    await act(async () => { finish(turn.t, 2, '已生成两张海报。'); await turn.done; });
    const [assistant] = persisted(turn.t.conversationId);
    expect(assistant.status).toBe('error');
    expect(assistant.content).toContain('已通过原图核验 1 张，另有 1 张未通过核验');
    expect(assistant.content).toContain('原图解码失败');
    expect(generateImage).toHaveBeenCalledTimes(2);
    expect(turns).toHaveLength(1);
  });

  it('lets a verified renamed media copy close the plan and finish without retrying the cache path or paid generation', async () => {
    const original = 'C:/cache/1797412970092528200_chat-image-sample.jpg';
    const copy = 'C:/workspace/控制台三视图.jpg';
    const todos = [{ content: '交付三视图图片附件', status: 'completed' }];
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      const request = args?.request as { operation?: string; name?: string; args?: { files?: { path: string }[] } } | undefined;
      if (cmd === 'desktop_harness_capability') {
        if (request?.operation === 'planning_todo_schema') return { type: 'function',
          function: { name: 'todo_write', description: 'Update tasks', parameters: { type: 'object', properties: { todos: { type: 'array' } } } } };
        if (request?.operation === 'planning_todo_write') return { todos, counts: { completed: 1, pending: 0, inProgress: 0 } };
        if (request?.name === 'present' && request.args?.files?.[0]?.path === original) {
          throw new Error('Office requires a regular file inside the bound project or this conversation’s deliverables.');
        }
      }
      if (cmd === 'desktop_runtime_verify_artifact' && args?.reference === copy) {
        const probe = await syntheticVerificationFixture(cmd, { ...args, reference: original });
        return { ...probe, reference: copy };
      }
      return previous(cmd, args);
    });
    generateImage.mockResolvedValueOnce({ media: [{ id: 'generated', path: original, type: 'image' }] });
    await renderRuntime('chat');
    const turn = await start('帮我生成三视图');
    await toolReply(turn.t, 1, call('image', 'generate_image', { prompt: '控制台三视图' }));
    await toolReply(turn.t, 2, call('cache', 'present', { files: [{ path: original }] }), true);
    await toolReply(turn.t, 3, call('attachment', 'present', { files: [{ path: copy }] }));
    expect(await toolReply(turn.t, 4, call('done', 'todo_write', { todos }))).toMatchObject({ todos });
    const summary = '已生成三视图，并附上图片。';
    expect(await toolReply(turn.t, 5, call('finish', 'finish_task', { summary }))).toEqual({ summary });
    await act(async () => {
      turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 5, summary });
      turn.t.native.resolve({ requestId: providerId(turn.t, 5), content: summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'completed', content: summary });
    expect(generateImage).toHaveBeenCalledOnce();
    expect(nativeCalls('present')).toHaveLength(2);
  });

  it.each(['reply', 'finish_task'])('preserves %s analysis and its receipt warning when a smaller attachment follows a refused archive', async end => {
    nativePermission = 'full'; workspacePath = directory;
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      const request = args?.request as { name?: string; args?: { files?: { path: string }[] } } | undefined;
      if (cmd === 'desktop_harness_capability' && request?.name === 'present' && request.args?.files?.[0]?.path === 'full.zip') {
        throw new Error('文件容量超过单文件上限。');
      }
      return previous(cmd, args);
    });
    await renderRuntime('chat');
    const turn = await start('核对数据，给我总结和报告。');
    await toolReply(turn.t, 1, call('first', 'present', { files: [{ path: 'full.zip' }] }), true);
    await toolReply(turn.t, 2, call('write-report', 'write', txt('report.txt', '结果为 1.28')));
    await toolReply(turn.t, 3, call('present-report', 'present', { files: [{ path: 'report.txt' }] }));
    const summary = '复核结果为 1.28。' + (end === 'finish_task' ? '测量记录。'.repeat(790) : '') + '详细数据见附件。';
    if (end === 'finish_task') {
      const result = await toolReply(turn.t, 4, call('finish', end, { summary })) as { summary: string };
      await act(async () => {
        turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 4, summary: result.summary });
        turn.t.native.resolve({ requestId: providerId(turn.t, 4), content: result.summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
        await turn.done;
      });
    } else {
      await act(async () => { finish(turn.t, 4, summary); await turn.done; });
    }
    const message = persisted(turn.t.conversationId)[0];
    expect(message.content).toContain(summary);
    expect(message.content.match(/附件核对/g)).toHaveLength(1);
    expect(message.content).toContain('未确认交付：「full.zip」');
    expect(message.status).toBe('error');
    expect(message.thinkingSteps).toContainEqual(expect.objectContaining({ id: message.id + ':thinking:delivery-answer', detail: summary }));
    expect(message.toolCalls.flatMap(getGeneratedFilesFromToolCall).map(file => file.name)).toEqual(['report.txt']);
    expect(nativeCalls('present')).toHaveLength(2);
    expect(nativeCalls('write')).toHaveLength(1);
    expect(turns).toHaveLength(1);
    const follow = await start('给我总结一下。');
    const context = JSON.stringify(follow.t.request.messages);
    expect(context).toContain('详细数据见附件。');
    expect(context).toContain('report.txt');
    expect(context).toContain('full.zip');
    await act(async () => { finish(follow.t, 1, '已概括。'); await follow.done; });
  });

  it('requests just one same-turn correction for a rejected present before finish without replaying the build', async () => {
    nativePermission = 'full'; workspacePath = directory;
    await renderRuntime('chat');
    const turn = await start('请把 Notes.exe 作为附件交付。');
    const files = [{ path: 'notes/publish/Notes.exe' }];
    await toolReply(turn.t, 1, call('publish', 'present', { files }), true);
    const summary = '附件已交付。';
    const gate = await toolReply(turn.t, 2, call('premature', 'finish_task', { summary }), true);
    expect(gate).toMatchObject({ kind: 'awaiting_file_delivery', inputs: [files[0].path] });
    const final = await toolReply(turn.t, 3, call('finish', 'finish_task', { summary })) as { summary:string };
    expect(final.summary).toContain('未交付');
    expect(nativeCalls('present')).toHaveLength(1);
    expect(nativeCalls('run_command')).toHaveLength(0);
    await act(async () => { await hook.stop(); await turn.done; });
  });

  it.each(['reply', 'finish_task'])('keeps an evidenced local build in %s without inventing a chat attachment', async end => {
    nativePermission = 'full'; workspacePath = directory;
    await renderRuntime('chat');
    const turn = await start('帮我做一个 Windows 桌面便签程序。');
    await toolReply(turn.t, 1, call('build', 'local_project', { operation: 'run', command: 'dotnet publish notes' }));
    const failure = await toolReply(turn.t, 2, call('publish', 'present', { files: [{ path: 'notes/publish/Notes.exe' }] }), true);
    expect(failure).toMatchObject({ source: 'dsh-native', nativeTool: 'present', error: expect.stringContaining('regular file') });
    const summary = '在本机双击 [Notes.exe](/C:/work/notes/publish/Notes.exe) 即可运行。聊天附件交付未成功。源码见[项目目录](/C:/work/notes)。';
    if (end === 'finish_task') {
      const result = await toolReply(turn.t, 3, call('finish', end, { summary })) as { summary: string };
      await act(async () => {
        turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 3, summary: result.summary });
        turn.t.native.resolve({ requestId: providerId(turn.t, 3), content: result.summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
        await turn.done;
      });
    } else {
      await act(async () => { finish(turn.t, 3, summary); await turn.done; });
    }
    const message = persisted(turn.t.conversationId)[0];
    expect(message.content).toContain(summary);
    expect(message.content).toContain('聊天附件未添加成功');
    expect(message.status).toBe('error');
    expect(message.toolCalls.flatMap(getGeneratedFilesFromToolCall)).toHaveLength(0);
    expect(turns).toHaveLength(1);
    expect(nativeCalls('present')).toHaveLength(1);
  });

  it('pins a specialized Native file when it returns and rejects finish after a later content change', async () => {
    await renderRuntime('chat');
    const turn = await start('保存 report.svg 并验证交付内容。');
    const written = await toolReply(turn.t, 1, call('write-report', 'write', txt('report.svg', '<svg/>'))) as { path: string };
    await toolReply(turn.t, 2, call('present-report', 'present', { files: [{ path: 'report.svg' }] }));
    await writeFile(written.path, 'changed after the receipt');
    const gate = await toolReply(turn.t, 3, call('finish', 'finish_task', { summary: 'report.svg 已全部完成。' }), true);
    expect(gate).toMatchObject({ kind: 'runtime_verification', nextAction: 'update_plan_then_repair' });
    expect(nativeCalls('write')).toHaveLength(1); expect(nativeCalls('present')).toHaveLength(1);
    await act(async () => { await hook.stop(); await turn.done; });
    expect(persisted(turn.t.conversationId)[0].status).not.toBe('completed');
    expect(await readFile(written.path, 'utf8')).toBe('changed after the receipt');
  });

  it.each(['restricted', 'configuration', 'failed'] as const)('keeps the actual MCP %s diagnostic visible without widening permissions or claiming uninstallation', async state => {
    mcpDiscoveryState = state; await renderRuntime('chat');
    const turn = await start('检查已配置 MCP 当前的连接和可用性。');
    const context = JSON.stringify(turn.t.request.messages);
    expect(context).toContain('不能据此断言未安装');
    if (state === 'restricted') expect(context).toContain('3 个 MCP 工具受会话权限限制');
    if (state === 'configuration') expect(context).toContain('MCP_COMMAND_NOT_FOUND');
    if (state === 'failed') expect(context).toContain('Native MCP discovery unavailable');
    expect(turn.t.request.tools.some(t => (t.function as { name: string }).name.startsWith('mcp__'))).toBe(false);
    await complete(turn, 1, '当前诊断已保留，工具列表未取得不等同未安装。');
    expect(persisted(turn.t.conversationId)[0].thinkingSteps?.some(step => step.title === 'MCP 连接与权限状态')).toBe(true);
    expect(nativePermission).toBe('workspace'); expect(execute).not.toHaveBeenCalled();
  });

  it('forwards only Native-captured document render images to the next model with file identities preserved', async () => {
    await renderRuntime('chat');
    const turn = await start('检查已有报告的第一页。');
    const output = await toolReply(turn.t, 1, call('render-document', 'document_render', { input: 'report.pptx', pages: [1] }));
    expect(output).toMatchObject({ source: 'dsh-native', nativeTool: 'document_render', sourceInput: 'report.pptx', operation: 'render', imageCount: 1,
      media: [{ type: 'image', path: 'C:/fixture/native-doc-page.png' }] });
    expect(argsFor('desktop_dsh_tool_result')[0]).toMatchObject({ observationImages: [renderedPng], isError: false });
    expect(argsFor('desktop_runtime_document_observation')[0]).toMatchObject({ conversationId: turn.t.conversationId, callId: 'render-document' });
    expect([...toolRows.values()][0].resultJson).not.toContain('data:image/');
    await complete(turn, 2, '已查看真实渲染页面，未修改原稿。');
    expect(nativeCalls('document_render')).toHaveLength(1); expect(execute).not.toHaveBeenCalled();
  });

  it('retains a settled render file but reports missing Native observation without pretending a visual review passed', async () => {
    await renderRuntime('chat'); documentObservationAvailable = false;
    const turn = await start('查看已有报告的第一页。');
    const output = await toolReply(turn.t, 1, call('render-document', 'document_render', { input: 'report.pptx', pages: [1] }), true);
    expect(output).toMatchObject({ files: [{ path: 'C:/fixture/native-doc-page.png' }], error: expect.stringContaining('observation unavailable') });
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('observationImages');
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('outcome');
    await complete(turn, 2, '渲染文件已保留，但未取得页面图像，尚未完成视觉检查。');
    expect(nativeCalls('document_render')).toHaveLength(1);
  });

  it('offers the native STEP edit and inspection tools when a user supplies an STP', async () => {
    nativePermission = 'full';
    await renderRuntime('chat');
    const turn = await start('帮我优化这个零件。', [{ id: 'part', type: 'file', path: 'C:/fixture/plate.STP' }]);
    expect(JSON.stringify(turn.t.request.messages)).toContain('cadPython');
    expect(turn.t.initialTools).toEqual(expect.arrayContaining(['inspect_cad','load_workspace_dependencies','import_attachment','run_command','present']));
    await act(async () => { finish(turn.t, 1, '正在检查输入。'); await turn.done; });
  });

  it.each(['inspect_cad','read_media'])('hands %s pixels to the model without treating observations as deliverables', async name => {
    await renderRuntime('chat'); const turn=await start('检查附件内容，不修改原文件。');
    const output=await toolReply(turn.t,1,call('native-read',name,{input:'source-reference'}));
    expect(output).toMatchObject({source:'dsh-native',nativeTool:name,sourceInput:'source-reference',imageCount:1,
      observationFiles:[{path:'C:/fixture/native-cad-media.png'}]});
    expect(output).not.toHaveProperty('files');
    expect(argsFor('desktop_dsh_tool_result')[0]).toMatchObject({observationImages:[renderedPng],isError:false});
    await complete(turn,2,'已检查本次真实观察结果。');
  });

  it('saves native previews by call without leaking pixels into chat history or claiming file delivery', async () => {
    const save = vi.spyOn(mediaReadPreviews, 'saveMediaReadPreviews').mockResolvedValueOnce(undefined);
    routeVision = true;
    await renderRuntime('chat');
    const turn = await start('检查这次生成的仪表板在小屏幕的布局。');
    const output = await toolReply(turn.t, 1, call('inspect-chart', 'read_image', { file_path: 'preview/tablet.png' }));
    expect(output).toMatchObject({ nativeTool: 'read_image', operation: 'image_view', imageCount: 1, width: 1280 });
    expect(output).not.toHaveProperty('sourcePath');
    expect(output).not.toHaveProperty('sourceSha256');
    expect(JSON.stringify(persisted(turn.t.conversationId))).toContain('C:/private/preview/tablet.png');
    expect(JSON.stringify(persisted(turn.t.conversationId))).toContain('f'.repeat(64));
    expect(output).not.toHaveProperty('files');
    expect(argsFor('desktop_dsh_tool_result')[0]).toMatchObject({ observationImages: [renderedPng], isError: false });
    expect(JSON.stringify(persisted(turn.t.conversationId))).not.toContain(renderedPng);
    expect(save).toHaveBeenCalledWith(expect.any(String), expect.any(String), [renderedPng], turn.t.conversationId, 'read_image');
    save.mockRestore();
    await complete(turn, 2, '已检查预览。');
  });

  it('uses only the local call ID for an explicitly linked work-in-progress image', async () => {
    routeVision = true;
    await renderRuntime('chat');
    const turn = await start('检查生成图，给我看看阶段效果，再继续调整。');
    await toolReply(turn.t, 1, call('stage-preview', 'read_image', { file_path: 'preview/tablet.png' }));
    await toolReply(turn.t, 2, call('stage-review', 'read_image', { file_path: 'preview/side.png' }), false,
      '检查布局。![预览](<preview/tablet.png>) ![其他](<preview/side.png>)');
    const assistant = persisted(turn.t.conversationId)[0];
    const step = assistant.thinkingSteps!.find(step => step.type === 'progress');
    expect(step).toMatchObject({ detail: '检查布局。', previewCallIds: [assistant.toolCalls[0].id] });
    expect(JSON.stringify(step)).not.toContain('.png');
    await complete(turn, 3, '已检查预览。');
  });

  it('lets the model repair a missing preview and inspect a different local output in the very same turn', async () => {
    routeVision = true;
    await renderRuntime('chat');
    const turn = await start('预览这次图表并检查图例。');
    documentObservationAvailable = false;
    const failed = await toolReply(turn.t, 1, call('lost-preview', 'read_image', { file_path: '预览/图表 01.png' }), true);
    expect(failed).toMatchObject({ error: expect.stringContaining('observation unavailable') });
    const [reply] = argsFor('desktop_dsh_tool_result');
    expect(reply).not.toHaveProperty('observationImages');
    expect(reply).not.toHaveProperty('outcome');
    expect(reply).not.toHaveProperty('stopAfterReceipt');
    documentObservationAvailable = true;
    const next = await toolReply(turn.t, 2, call('repaired-preview', 'read_image', { file_path: '预览/图表 修订版.png' }));
    expect(next).toMatchObject({ imageCount: 1, sourceInput: '预览/图表 修订版.png' });
    expect(argsFor('desktop_dsh_tool_result')[1]).toMatchObject({ observationImages: [renderedPng] });
    await complete(turn, 3, '已检查修订版。');
    expect(turns).toHaveLength(1);
  });

  it('blocks read_image after a mid-turn downgrade to read-only, without dispatching native image reads', async () => {
    routeVision = true;
    await renderRuntime('chat');
    const turn = await start('检查最新生成的商品预览图。');
    nativePermission = 'read_only';
    const result = await toolReply(turn.t, 1, call('denied-preview', 'read_image', { file_path: 'preview.png' }), true);
    expect(result).toMatchObject({ error: expect.stringContaining('未执行') });
    expect(nativeCalls('read_image')).toHaveLength(0);
    expect(argsFor('desktop_runtime_document_observation')).toHaveLength(0);
    await complete(turn, 2, '当前只读，未读取预览。');
  });

  it.each([false, undefined])('does not offer a local image channel to an unsupported or unknown route (%s)', async supportsVision => {
    routeVision = supportsVision;
    await renderRuntime('chat');
    const turn = await start('检查图表。');
    expect(turn.t.request.tools.map(t => (t.function as {name: string}).name)).not.toContain('read_image');
    await complete(turn, 1, '未读取新图片。');
  });

  it('returns actual audio transcription without requesting nonexistent video pixels', async () => {
    await renderRuntime('chat'); const turn=await start('转写音频附件。');
    const output=await toolReply(turn.t,1,call('native-audio','read_media',{input:'audio-source'}));
    expect(output).toMatchObject({nativeTool:'read_media',imageCount:0,transcript:'The actual native speech fixture.'});
    expect(argsFor('desktop_runtime_document_observation')).toHaveLength(0);
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('observationImages');
    await complete(turn,2,'已返回本次转写文字。');
  });

  it.each(['document_render', 'inspect_cad', 'read_media'])('uses the admitted raw ID for discovered %s execution and capture, while preserving UI artifact IDs', async name => {
    await renderRuntime('chat');
    const turn = await start('读取附件并检查实际内容。');
    const discovered = await toolReply(turn.t, 1, call('provider-discovery', 'search_tools', { query: name }));
    expect(discovered).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name })]) });
    const rawId = 'provider-observation-call';
    const args = name === 'document_render' ? { input: 'report.pptx', pages: [1] } : { input: 'source-reference' };
    const output = await toolReply(turn.t, 2, call(rawId, name, args));
    const row = [...toolRows.values()].find(row => row.toolName === name)!;
    expect(row.id).not.toBe(rawId);
    expect(row.id).toMatch(/^dsh-r2-t1-/);
    expect(nativeCalls(name)[0]).toMatchObject({ conversationId: turn.t.conversationId,
      request: { round: 2, callId: rawId, name, args } });
    expect((nativeCalls(name)[0].request as Record<string, unknown>)).not.toHaveProperty('displayCallId');
    expect(argsFor('desktop_runtime_document_observation')).toEqual([{ conversationId: turn.t.conversationId, callId: rawId }]);
    expect(output).toMatchObject({ [name === 'document_render' ? 'files' : 'observationFiles']: [{ id: `${row.id}-file-1` }] });
    expect(argsFor('desktop_dsh_tool_result').find(reply => reply.callId === rawId)).toMatchObject({ round: 2, isError: false, observationImages: [renderedPng] });
    await complete(turn, 3, '已检查真实原生观察结果。');
  });

  it('keeps ordinary desktop questions free of unrelated instructions and diagnostics', async () => {
    mcpDiscoveryState = 'failed';
    await renderRuntime('chat');
    const turn = await start('1加1等于几');
    const instructions = turn.t.request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    expect(instructions.length).toBeLessThan(800);
    expect(instructions).toMatch(/权限.*沙盒.*计费/);
    expect(instructions).toContain('回执');
    expect(instructions).not.toMatch(/MCP|Blender|建模|插件|Markdown|设计|PPTX|samplingMode|create_agent|Skill 目录|subagent/);
    await complete(turn, 1, '2');
  });

  it('publishes scoped skill summaries as data and refreshes them without retaining removed skills', async () => {
    const marker = 'project-example-untrusted-text';
    projectSkillCatalog = [{ name: 'example', provider: 'project', description: marker }];
    await renderRuntime('chat');
    const turn = await start('看看当前项目提供哪些技能。');
    const catalog = turn.t.request.messages.filter(message => JSON.stringify(message).includes(marker));
    expect(catalog).toHaveLength(1);
    expect(catalog[0].role).toBe('user');
    const media = await toolReply(turn.t, 1, call('find-media', 'search_tools', { query: '视频分析' }));
    expect(media).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: 'read_media' })]) });
    expect(media).not.toHaveProperty('skills');
    const discovery = await toolReply(turn.t, 2, call('find-project', 'search_tools', { query: '项目技能' }));
    expect(discovery).toMatchObject({ skills: projectSkillCatalog });
    await complete(turn, 3, '提供 example。');
    projectSkillCatalog = [];
    const next = await start('1加1等于几');
    expect(JSON.stringify(next.t.request.messages)).not.toContain(marker);
    await act(async () => { finish(next.t, 1, '2'); await next.done; });
    expect(persisted(next.t.conversationId).slice(-1)[0]).toMatchObject({ content: '2', status: 'completed' });
  });

  it('keeps the desktop demo request free of legacy file tools and default HTML instructions', async () => {
    await renderRuntime('chat');
    const turn = await start('帮我做一个windows桌面便签的demo');
    const { messages, tools } = turn.t.request;
    const instructions = messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    const names = tools.map(tool => (tool.function as { name: string }).name);
    expect(names).toEqual(expect.arrayContaining(['write', 'present', 'create_ui_prototype']));
    expect(instructions.match(/无需先选择项目/g)).toHaveLength(1);
    expect(instructions).toContain('用户指定的平台、运行方式和格式');
    expect(instructions).not.toMatch(/samplingMode|建模|HTML|Markdown|PPTX/);
    expect(tools.filter(t => JSON.stringify(t).includes('samplingMode=overview')).map(t => (t.function as { name: string }).name)).toEqual(['read_media']);
    expect(instructions).not.toContain('PPTX 先规划');
    expect(instructions + JSON.stringify(tools)).not.toMatch(/create_file|单文件 HTML|自包含 HTML|普通交互原型优先|未指定格式的交互原型/);
    await complete(turn, 1, '尚未生成文件。');
  });

  it('offers Native file authoring in desktop chat without a project or old template fallback', async () => {
    await renderRuntime('chat'); expect(workspacePath).toBeNull();
    const turn = await start('准备制作一份报告，先确认原生依赖。');
    const names = turn.t.request.tools.map(t => (t.function as { name: string }).name);
    expect(names).toEqual(expect.arrayContaining(['write', 'read', 'edit', 'run_command', 'present', 'load_workspace_dependencies']));
    expect(names).not.toContain('create_file');
    const result = await toolReply(turn.t, 1, call('deps', 'load_workspace_dependencies', {}));
    expect(result).toMatchObject({ python: 'C:/runtime/python.exe', source: 'dsh-native' });
    expect(result).not.toHaveProperty('files');
    await complete(turn, 2, '已确认原生依赖路径，尚未创建报告。');
    expect(argsFor('chat_create_file')).toHaveLength(0);
  });

  it.each(['timedOut', 'aborted', 'native-transport'] as const)('keeps Native run_command %s open for inspection without replay or a false success', async kind => {
    await renderRuntime('chat');
    nativeCommandResult = kind === 'native-transport' ? new Error('NATIVE_EXECUTION_OUTCOME_UNKNOWN: Native reply lost')
      : { cwd: directory, kind: 'foreground', exitCode: null, timedOut: kind === 'timedOut', aborted: kind === 'aborted',
        code: 'SANDBOX_PREPARATION_FAILED',
        stdout: { text: 'partial', truncated: false }, stderr: { text: '', truncated: false } };
    const turn = await start('运行原生文档脚本。');
    const result = await toolReply(turn.t, 1, call('native-command', 'run_command', { command: 'python build.py', description: 'Build report' }), true);
    expect(result).toMatchObject({ code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true });
    expect(argsFor('desktop_dsh_tool_result').find(r => r.callId === 'native-command')).toMatchObject({ isError: true, outcome: 'unknown' });
    await toolReply(turn.t, 2, call('inspect-missing', 'read', { file_path: 'duplicate.txt' }), true);
    await act(async () => { finish(turn.t, 3, '检查不到目标文件。'); await turn.done; });
    expect(persisted(turn.t.conversationId)[0].content).toContain('仍未确认');
    expect(persisted(turn.t.conversationId)[0].content).toContain('检查不到目标文件');
    expect(nativeCalls('run_command')).toHaveLength(1); expect(nativeCalls('write')).toHaveLength(0);
    expect(turns).toHaveLength(1);
    expect(ackIds()).toEqual([1, 2, 3].map(round => providerId(turn.t, round)));
    expect(persisted(turn.t.conversationId)[0].status).toBe('error');
    expect(confirmFullPermission).not.toHaveBeenCalled();
    expect(await fileNames()).toHaveLength(0);
  });

  it('returns to diagnosis if the runtime disconnects after a lost command receipt', async () => {
    nativePermission = 'full';
    searchResponses.push({ results: [{ title: 'fixture', url: 'https://example.com/fixture', content: '可读取的资料。' }] });
    await renderRuntime('canvas');
    canvasTarget = 'unknown-after-read'; enableDshCanvasPlugin(canvasTarget, 'dsh-office');
    nativeCommandResult = new Error('NATIVE_EXECUTION_OUTCOME_UNKNOWN: Native reply lost');
    const turn = await start('查找公开资料，运行文档脚本。');
    await toolReply(turn.t, 1, call('read-source', 'web_search', { query: 'fixture' }));
    await toolReply(turn.t, 2, call('uncertain', 'run_command', { command: 'python build.py', description: 'Build report' }), true);
    await diagnose(turn, () => turn.t.native.reject(new Error('操作的结果尚未确认')));
    expect(turns).toHaveLength(2);
    expect(nativeCalls('run_command')).toHaveLength(1);
    expect(persisted(turn.t.conversationId)[0].status).toBe('error');
  });

  it.each(['chat', 'canvas'] as const)('keeps an alternative verified file after a known command failure in %s', async profile => {
    nativePermission = 'full';
    await renderRuntime(profile);
    if (profile === 'canvas') { canvasTarget = 'fallback-file'; enableDshCanvasPlugin(canvasTarget, 'dsh-office'); }
    const turn = await start('整理一份 notes.txt 备忘录。');
    nativeCommandResult = { cwd: directory, kind: 'foreground', exitCode: 1, signal: null, timedOut: false, aborted: false,
      stdout: { text: '', truncated: false }, stderr: { text: 'formatter not found', truncated: false } };
    await toolReply(turn.t, 1, call('format', 'run_command', { command: 'format-notes', description: 'Format notes' }), true);
    const missing = await toolReply(turn.t, 2, call('lookup', 'read', { file_path: 'unavailable.txt' }), true);
    expect(missing).toMatchObject({ code: 'TOOL_READ_FAILED' });
    await toolReply(turn.t, 3, call('alternative', 'write', txt('notes.txt', '备忘录内容')));
    await toolReply(turn.t, 4, call('publish', 'present', { files: [{ path: 'notes.txt' }] }));
    const summary = '已改用文本工具写入并交付 notes.txt。';
    expect(await toolReply(turn.t, 5, call('finish', 'finish_task', { summary }))).toMatchObject({ summary });
    await act(async () => {
      turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 5, summary });
      turn.t.native.resolve({ requestId: providerId(turn.t, 5), content: summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    const [answer] = persisted(turn.t.conversationId);
    expect(answer).toMatchObject({ status: 'completed', content: summary });
    expect(answer.toolCalls[0]).toMatchObject({ toolName: 'run_command', status: 'error' });
    expect(answer.toolCalls.flatMap(getGeneratedFilesFromToolCall)).toHaveLength(1);
    expect(nativeCalls('run_command')).toHaveLength(1);
  });

  const failedBuild = () => ({ cwd: directory, kind: 'foreground', exitCode: 2, signal: null, timedOut: false, aborted: false,
    stdout: { text: '', truncated: false }, stderr: { text: 'ModuleNotFoundError: No module named fixture', truncated: false } });
  const buildCommand = { command: 'python build.py', description: 'Check local script' };

  it('repairs malformed cwd and missing delivery paths in workspace mode without launching or delivering twice', async () => {
    nativePermission = 'workspace';
    await renderRuntime('chat');
    const turn = await start('帮我看看改一下这个小游戏，看看有啥Bug', [
      { id: 'source-game', type: 'file', path: 'C:/fixture/original.html', mimeType: 'text/html' },
    ]);
    nativeCommandResult = { kind: 'argument_rejection', code: 'INVALID_COMMAND_WORKDIR',
      error: '命令未启动，工作目录无效。', dispatched: false, outcome: 'needs_adjustment' };
    const bad = await toolReply(turn.t, 1, call('bad', 'run_command', { ...buildCommand, workdir: 'C:"} malformed' }), true);
    expect(bad).toMatchObject({ dispatched: false, failureGuidance: { kind: 'fix_input', instruction: expect.stringContaining('workdir') } });
    nativeCommandResult = undefined;
    await toolReply(turn.t, 2, call('check', 'run_command', buildCommand));
    await toolReply(turn.t, 3, call('save', 'write', txt('index.html', '<!doctype html><h1>已修正</h1>')));
    const delivery = await toolReply(turn.t, 4, call('bad-list', 'present', { files: [{ description: '页面' }] }), true);
    expect(delivery).toMatchObject({ dispatched: false, code: 'INVALID_PRESENT_ARGUMENTS', workspaceFiles: ['index.html'],
      failureGuidance: { kind: 'fix_input' }, error: expect.stringContaining('files[0].path') });
    expect(nativeCalls('present')).toHaveLength(0);
    expect(await toolReply(turn.t, 5, call('early', 'finish_task', { summary: '文件已保存' }), true))
      .toMatchObject({ kind: 'awaiting_local_repair', workspaceFiles: ['index.html'] });
    await toolReply(turn.t, 6, call('deliver', 'present', { files: [{ path: 'index.html' }] }));
    const summary = '已修正并交付 index.html。';
    expect(await toolReply(turn.t, 7, call('done', 'finish_task', { summary }))).toMatchObject({ summary });
    await act(async () => {
      turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 7, summary });
      turn.t.native.resolve({ requestId: providerId(turn.t, 7), content: summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    expect(nativeCalls('write')).toHaveLength(1);
    expect(nativeCalls('present')).toHaveLength(1);
    expect(persisted(turn.t.conversationId)[0].status).toBe('completed');
  });

  it('allows one delivery-only recovery if a workspace turn ends after a malformed list', async () => {
    nativePermission = 'workspace';
    await renderRuntime('chat');
    const turn = await start('生成一份 review.txt。');
    await toolReply(turn.t, 1, call('save', 'write', txt('review.txt', '结果')));
    await toolReply(turn.t, 2, call('missing-path', 'present', { files: [{}] }), true);
    await act(async () => {
      finish(turn.t, 3, '没有文件。');
      await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 3000 });
    });
    const resumed = turns[1];
    const names = resumed.request.tools.map(t => (t.function as { name: string }).name);
    expect(names).toContain('present');
    expect(names.every(name => ['present', 'read', 'finish_task'].includes(name))).toBe(true);
    expect(JSON.stringify(resumed.request.messages)).toContain('review.txt');
    await toolReply(resumed, 1, call('deliver', 'present', { files: [{ path: 'review.txt' }] }));
    await complete({ t: resumed, done: turn.done }, 2, '已交付 review.txt。');
    expect(turns).toHaveLength(2);
    expect(nativeCalls('write')).toHaveLength(1);
    expect(nativeCalls('present')).toHaveLength(1);
  });

  it('uses a full-access local failure receipt to repair a script without confirmation or blind replay', async () => {
    nativePermission = 'full';
    await renderRuntime('chat');
    const turn = await start('检查本地脚本并修复已知错误。');
    expect(turn.t.request.tools.map(t => (t.function as {name: string}).name)).not.toContain('ask_user_question');
    nativeCommandResult = failedBuild();
    const failed = await toolReply(turn.t, 1, call('bad', 'run_command', buildCommand), true);
    expect(failed).toMatchObject({ failureGuidance: { kind: 'inspect_output', diagnosis: 'python_import' } });
    expect(await toolReply(turn.t, 2, call('early', 'finish_task', { summary: '已经完成。' }), true))
      .toMatchObject({ kind: 'awaiting_local_repair' });
    expect(await toolReply(turn.t, 3, call('again', 'run_command', { ...buildCommand, description: 'Try again' }), true))
      .toMatchObject({ failureGuidance: { diagnosis: 'python_import' } });
    expect(nativeCalls('run_command')).toHaveLength(2);
    await toolReply(turn.t, 4, call('fix', 'write', txt('build.py', 'print("fixed")')));
    nativeCommandResult = undefined;
    await toolReply(turn.t, 5, call('check', 'run_command', buildCommand));
    const answer = await complete(turn, 6, '已修改脚本并通过检查。');
    expect(nativeCalls('run_command')).toHaveLength(3);
    expect(answer.toolCalls[0].resultJson).toContain('python_import');
    expect(hook.pendingToolApproval).toBeFalsy();
  });

  it('continues one premature plain answer in a local-only full-access repair round', async () => {
    nativePermission = 'full';
    await renderRuntime('chat');
    const turn = await start('检查本地脚本并修复错误。');
    nativeCommandResult = failedBuild();
    await toolReply(turn.t, 1, call('bad', 'run_command', buildCommand), true);
    await act(async () => {
      finish(turn.t, 2, '无法继续。');
      await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 3000 });
    });
    const resumed = turns[1];
    const names = resumed.request.tools.map(t => (t.function as { name: string }).name);
    expect(names).toContain('run_command');
    expect(names).not.toContain('generate_image');
    expect(JSON.stringify(resumed.request.messages)).toContain('python_import');
    expect(JSON.stringify(resumed.request.messages)).toContain('build.py');
    nativeCommandResult = undefined;
    await toolReply(resumed, 1, call('check', 'run_command', { ...buildCommand, command: 'python -I build.py' }));
    await complete({ t: resumed, done: turn.done }, 2, '已验证脚本。');
    expect(turns).toHaveLength(2);
  });

  it('does not claim success if the extra local repair round returns only prose', async () => {
    nativePermission = 'full';
    await renderRuntime('chat');
    const turn = await start('检查脚本并修复错误。');
    nativeCommandResult = failedBuild();
    await toolReply(turn.t, 1, call('bad', 'run_command', buildCommand), true);
    await act(async () => {
      finish(turn.t, 2, '修复已完成。');
      await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 3000 });
      finish(turns[1], 1, '修复已完成。');
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'error', content: expect.stringContaining('还没有修复成功') });
    expect(turns).toHaveLength(2);
  });

  it('respects an explicit stop on failure in full-access local repair', async () => {
    nativePermission = 'full';
    await renderRuntime('chat');
    const turn = await start('检查本地脚本，失败就停。');
    nativeCommandResult = failedBuild();
    await toolReply(turn.t, 1, call('bad', 'run_command', buildCommand), true);
    await act(async () => { finish(turn.t, 2, '检查失败。'); await turn.done; });
    expect(turns).toHaveLength(1);
    expect(nativeCalls('run_command')).toHaveLength(1);
  });

  it('retains a known nonzero Native command result for repair without marking it unknown', async () => {
    await renderRuntime('chat');
    nativeCommandResult = { cwd: directory, kind: 'foreground', exitCode: 2, signal: null, timedOut: false, aborted: false,
      stdout: { text: '', truncated: false }, stderr: { text: 'SyntaxError: fixture', truncated: false } };
    const turn = await start('检查脚本并修复已知错误。');
    const failed = await toolReply(turn.t, 1, call('first', 'run_command', { command: 'python build.py', description: 'Inspect known failure' }), true);
    expect(failed).toMatchObject({ exitCode: 2, stderr: { text: 'SyntaxError: fixture' } });
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('outcome');
    nativeCommandResult = undefined;
    await toolReply(turn.t, 2, call('repaired', 'run_command', { command: 'python build.py', description: 'Run repaired script' }));
    await complete(turn, 3, '脚本检查已通过，未声称交付文件。');
    expect(nativeCalls('run_command')).toHaveLength(2);
  });

  it.each(['coded-exception', 'legacy-exception', 'invalid-temp', 'native-receipt'] as const)('returns Native sandbox %s failure and lets the model use file tools', async kind => {
    await renderRuntime('chat');
    const diagnostic = 'sandbox-local: windows-acl temp directory ACL grant: Win32 5. The command did not run; check workspace and temp permissions.';
    nativeCommandResult = kind === 'native-receipt'
      ? { code: 'SANDBOX_PREPARATION_FAILED', error: diagnostic, sandbox: { runnerFailed: true } }
      : kind === 'invalid-temp'
        ? new Error('SANDBOX_INVALID_TEMP_ROOT: sandbox-local: windows-acl temp root must be outside the workspace. The command did not run.')
        : new Error(`${kind === 'coded-exception' ? 'SANDBOX_PREPARATION_FAILED: ' : ''}${diagnostic}`);
    const turn = await start('执行脚本检查实际文件。');
    const result = await toolReply(turn.t, 1, call('sandbox-preflight', 'run_command', { command: 'python build.py', description: 'Inspect actual file' }), true);
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('stopAfterReceipt');
    expect(result).toMatchObject({ source: 'dsh-native', nativeTool: 'run_command', dispatched: false,
      code: kind === 'invalid-temp' ? 'SANDBOX_INVALID_TEMP_ROOT' : 'SANDBOX_PREPARATION_FAILED', environmentBlocked: true });
    expect(result).not.toHaveProperty('outcomeUnknown');
    expect(JSON.stringify(result)).toContain('The command did not run');
    expect([...toolRows.values()].find(row => row.toolName === 'run_command')).toMatchObject({ status: 'error' });
    await toolReply(turn.t, 2, call('inspect', 'read', { file_path: 'build.py' }), true);
    await act(async () => { finish(turn.t, 3, '脚本没有找到，命令未运行。'); await turn.done; });
    expect(nativeCalls('read')).toHaveLength(1);
    expect(nativeCalls('run_command')).toHaveLength(1);
    expect(turns).toHaveLength(1);
    expect(argsFor('desktop_dsh_cancel')).toHaveLength(0);
    expect(confirmFullPermission).not.toHaveBeenCalled();
    expect(ackIds()).toEqual([providerId(turn.t, 1), providerId(turn.t, 2), providerId(turn.t, 3)]);
    expect(nativePermission).toBe('workspace');
    if (kind === 'coded-exception') {
      // A fresh user request after the environment is fixed is still admitted.
      nativeCommandResult = undefined;
      const retry = await start('环境已修好，重新运行检查。');
      await toolReply(retry.t, 1, call('sandbox-fixed', 'run_command', { command: 'python build.py', description: 'Retry after environment repair' }));
      await act(async () => { finish(retry.t, 2, '检查已完成。'); await retry.done; });
      const retriedMessages = persisted(retry.t.conversationId);
      expect(retriedMessages[retriedMessages.length - 1]).toMatchObject({ status: 'completed', content: '检查已完成。' });
      expect(nativeCalls('run_command')).toHaveLength(2);
      expect(nativePermission).toBe('workspace');
    }
  });

  it('lets the model request permission after an environment failure without replaying successful writes', async () => {
    const decision = deferred<boolean>();
    confirmFullPermission.mockReturnValue(decision.promise);
    await renderRuntime('chat');
    const request = '编写 build.py 并执行一次，检查脚本输出。';
    const turn = await start(request);
    await toolReply(turn.t, 1, call('save', 'write', txt('build.py', 'print(42)')));
    nativeCommandResult = new Error('SANDBOX_PREPARATION_FAILED: Windows ACL grant failed, command did not run');
    await toolReply(turn.t, 2, call('blocked', 'run_command', buildCommand), true);
    expect(argsFor('desktop_dsh_tool_result').find(r => r.callId === 'blocked')).not.toHaveProperty('stopAfterReceipt');
    expect(confirmFullPermission).not.toHaveBeenCalled();
    await act(async () => {
      toolRound(turn.t, 3, call('permission', 'request_full_permission', { reason: '运行用户指定的脚本需要本机命令。' }));
      await vi.waitFor(() => expect(confirmFullPermission).toHaveBeenCalledTimes(1), { timeout: 3_000 });
      expect(nativePermission).toBe('workspace');
      expect(turns).toHaveLength(1);
      expect(nativeCalls('run_command')).toHaveLength(1);
      nativeCommandResult = undefined;
      decision.resolve(true);
    });
    await waitForPermissionHandoff(turn.t);
    const resumed = turns[1];
    expect(nativePermission).toBe('full');
    expect(resumed.conversationId).toBe(turn.t.conversationId);
    expect(resumed.request.requestId).not.toBe(turn.t.request.requestId);
    const context = JSON.stringify(resumed.request.messages);
    expect(context).toContain(request);
    expect(context).toContain('SANDBOX_PREPARATION_FAILED');
    expect(context).toContain('write');
    await toolReply(resumed, 1, call('run-once', 'run_command', buildCommand));
    await complete({ ...turn, t: resumed }, 2, '脚本已运行。');
    expect(argsFor('desktop_dsh_cancel')).toHaveLength(1);
    expect(nativeCalls('write')).toHaveLength(1);
    expect(nativeCalls('run_command')).toHaveLength(2);
    expect(confirmFullPermission).toHaveBeenCalledTimes(1);
    expect(ackIds()).toEqual([providerId(turn.t, 1), providerId(turn.t, 2), providerId(turn.t, 3), providerId(resumed, 1), providerId(resumed, 2)]);
    expect(persisted(turn.t.conversationId)).toHaveLength(1);
  });

  it.each(['missing-ack', 'full'] as const)('does not request Full on Native sandbox stop with %s', async kind => {
    if (kind === 'full') nativePermission = 'full';
    await renderRuntime('chat');
    nativeCommandResult = new Error('SANDBOX_PREPARATION_FAILED: command did not run');
    const turn = await start('执行脚本检查实际文件。');
    await toolReply(turn.t, 1, call('blocked', 'run_command', buildCommand), true);
    await act(async () => {
      turn.t.native.reject(new Error(kind === 'full' ? 'SANDBOX_ENVIRONMENT_BLOCKED: command did not run' : 'lost host acknowledgement'));
      await turn.done;
    });
    expect(confirmFullPermission).not.toHaveBeenCalled();
    expect(nativeCalls('run_command')).toHaveLength(1);
    expect(turns).toHaveLength(1);
  });

  it.each(['reply', 'finish_task'])('lets the model resolve workspace errors and report the local output through %s', async end => {
    nativePermission = 'full'; workspacePath = directory;
    await renderRuntime('chat');
    const turn = await start('请给我处理这些文件，把图片都加上 17*20*0.5cm 的尺寸标注，完成后放在原目录的新文件夹。');
    const failure = await toolReply(turn.t, 1, call('missing', 'read', { file_path: 'output.log' }), true);
    expect(failure).toMatchObject({ error: expect.stringContaining('not found') });
    await toolReply(turn.t, 2, call('annotate', 'run_command', { command: 'python annotate.py', description: '批量标注' }));
    const summary = '已保存到原目录下的「已标注」文件夹，原图保留。';
    if (end === 'finish_task') {
      expect(await toolReply(turn.t, 3, call('finish', end, { summary }))).toEqual({ summary });
      await act(async () => {
        turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 3, summary });
        turn.t.native.resolve({ requestId: providerId(turn.t, 3), content: summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
        await turn.done;
      });
    } else {
      await act(async () => { finish(turn.t, 3, summary); await turn.done; });
    }
    const answer = persisted(turn.t.conversationId)[0];
    expect(answer).toMatchObject({ status: 'completed', content: summary });
    expect(answer.toolCalls[0]).toMatchObject({ status: 'error', toolName: 'read' });
    expect(nativeCalls('run_command')).toHaveLength(1);
    expect(nativeCalls('present')).toHaveLength(0);
    expect(turns).toHaveLength(1);
  });

  it('rechecks Native file permissions immediately before dispatch and never marks preflight refusal unknown', async () => {
    await renderRuntime('chat');
    const turn = await start('保存一份本地记录。');
    nativePermission = 'read_only';
    const result = await toolReply(turn.t, 1, call('not-started', 'write', txt('denied.txt', 'must not write')), true);
    expect(result).toMatchObject({ error: expect.stringContaining('未执行') });
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('outcome');
    expect(nativeCalls('write')).toHaveLength(0); expect(await fileNames()).toHaveLength(0);
    await act(async () => { finish(turn.t, 2, '权限已经变更，未执行文件写入。'); await turn.done; });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'error', content: '权限已经变更，未执行文件写入。' });
  });

  it('offers only Native read capabilities during planning, preserving present/render without authoring', async () => {
    routeVision = true;
    await renderRuntime('chat');
    saveWorkspacePreferences(hook.activeConversationId!, { ...defaultWorkspacePreferences, planning: true });
    const turn = await start('只检查现有文档，不修改。');
    const names = turn.t.request.tools.map(t => (t.function as { name: string }).name);
    expect(names).toEqual(expect.arrayContaining(['read', 'load_workspace_dependencies', 'document_render', 'present', 'read_media']));
    for (const name of ['write', 'edit', 'run_command', 'create_file', 'read_image']) expect(names).not.toContain(name);
    const instructions = turn.t.request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(instructions).toContain('计划模式已开启');
    expect(instructions).not.toContain('samplingMode=overview');
    expect(turn.t.request.tools).toContainEqual(expect.objectContaining({
      function: expect.objectContaining({ name: 'read_media', description: expect.stringContaining('samplingMode=overview') }),
    }));
    expect(instructions).not.toMatch(/create_file|write\/read\/edit|修改媒体用/);
    await complete(turn, 1, '当前只读，未执行修改。');
  });

  it('diagnoses a lost vendor response via computer use, then accepts new work in the same conversation', async () => {
    const name = 'mcp__studio__apply';
    nativePermission = 'full'; mcpNames = [name]; mcpTransportUnknown = true;
    const boundary = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd === 'desktop_harness_computer_available') return true;
      if (cmd === 'desktop_harness_local_tool' && args?.tool === 'desktop_control') return { apps: ['studio'] };
      return boundary(cmd, args);
    });
    await renderRuntime('chat');
    const turn = await start('应用当前材质，失败请查窗口。');
    await toolReply(turn.t, 1, call('catalog', 'search_tools', { query:name }));
    await toolReply(turn.t, 2, call('uncertain', name, {}), true);
    await act(async () => {
      turn.t.native.reject(new Error('原生操作结果尚未确认'));
      await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout:3500 });
    });
    const diagnosis = turns[1];
    const catalog = JSON.stringify(diagnosis.request.tools);
    expect(catalog).toContain('desktop_control');
    expect(catalog).not.toMatch(/"click"|"type"\s*,|"press_key"|mcp__|run_command/);
    const apps = await toolReply(diagnosis, 1, call('look', 'desktop_control', { operation:'list_apps' }));
    expect(apps).toMatchObject({ apps:['studio'] });
    const answer = '应用还在运行，请把提示框截图发来。';
    await act(async () => { finish(diagnosis, 2, answer); await turn.done; });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status:'error', content:answer });
    expect(hook.busy).toBe(false);
    const next = await start('先换个任务，整理一份新的备忘录。');
    expect(next.t.conversationId).toBe(turn.t.conversationId);
    expect(JSON.stringify(next.t.request.messages)).toContain('请把提示框截图发来');
    await toolReply(next.t, 1, call('write-new', 'write', txt('new-note.txt', '明天开会')));
    await act(async () => { finish(next.t, 2, '备忘录已写入。'); await next.done; });
    expect(nativeCalls('write')).toHaveLength(1);
    expect(argsFor('desktop_harness_capability').filter(r => (r.request as {operation:string}).operation === 'mcp_call')).toHaveLength(1);
    expect(hook.busy).toBe(false);
  });

  it.each(['mcp__blender__get_scene_info','mcp__keyshot__keyshot_status'])('explains an unknown %s receipt with no access to tools or replay', async name => {
    nativePermission = 'full'; mcpNames = [name]; mcpTransportUnknown = true;
    await renderRuntime('chat');
    const turn = await start('读取已连接应用的实际场景。');
    await toolReply(turn.t, 1, call('discover-host-tool', 'search_tools', { query: name }));
    const output = await toolReply(turn.t, 2, call('unknown-host-tool', name, {}), true);
    expect(output).toMatchObject({ code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true });
    expect(argsFor('desktop_dsh_tool_result').find(row => row.callId === 'unknown-host-tool')).toMatchObject({ outcome: 'unknown' });
    const reply = '本次没有收到应用的回复，暂时无法核实场景。';
    await act(async () => {
      turn.t.native.reject(new Error('原生操作结果尚未确认'));
      // The DSH client allows one second for late native receipts after a rejection.
      await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 3500 });
      const recovery = turns[1];
      expect(recovery.request.tools).toEqual([]);
      expect(recovery.request.requestId).not.toBe(turn.t.request.requestId);
      expect(JSON.stringify(recovery.request.messages)).toContain(name);
      if (name.includes('keyshot')) expect(JSON.stringify(recovery.request.messages)).toContain('请求超时');
      finish(recovery, 1, reply);
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0].content).toBe(reply);
    expect(argsFor('desktop_dsh_tool_result').filter(row => row.callId === 'unknown-host-tool')).toHaveLength(1);
    expect(persisted(turn.t.conversationId)[0].status).toBe('error');
  });

  it('keeps mixed web evidence and a settled file without completing through the invalid-tool recovery bypass', async () => {
    nativePermission = 'full';
    searchResponses.push({ results: [{ title: 'Actual fixture source', url: 'https://example.com/fixture', content: '已读取的原始资料。' }] });
    await renderRuntime('canvas');
    canvasTarget = 'mixed-files'; enableDshCanvasPlugin(canvasTarget, 'dsh-office');
    const turn = await start('查找公开资料并记录要点。');
    await toolReply(turn.t, 1, call('read-source', 'web_search', { query: 'fixture source' }));
    await toolReply(turn.t, 2, call('write-notes', 'write', txt('mixed-notes.svg', '<svg><text>实际保存的资料要点</text></svg>')));
    await toolReply(turn.t, 3, call('present-notes', 'present', { files: [{ path: 'mixed-notes.svg' }] }));
    artifactReadbackFailure = true;
    await act(async () => {
      turn.t.native.reject(new Error('未提供的工具：invalid-fixture-tool'));
      await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 3_000 });
    });
    expect(turns[1].request.tools).toEqual([]);
    await act(async () => { finish(turns[1], 1, '所有步骤已全部完成并保存。'); await turn.done; });
    const assistant = persisted(turn.t.conversationId)[0];
    expect(assistant.status, assistant.content).toBe('error');
    expect(assistant.content).toContain('验证失败');
    expect(assistant.content).not.toContain('所有步骤已全部完成');
    expect(assistant.toolCalls.flatMap(getGeneratedFilesFromToolCall)).toHaveLength(1);
    expect(await fileNames()).toHaveLength(1);
  });

  it.each(['replace', 'insert'])('returns a missing %s version before dispatch and lets the same turn read the file', async operation => {
    nativePermission = 'full'; workspacePath = directory; projectHooksEnabled = true;
    await writeFile(join(directory, 'value.txt'), '41');
    await renderRuntime('chat');
    const turn = await start('检查项目文件并修复。');
    const edit = { operation, path: 'value.txt', newText: '42', ...(operation === 'replace' ? { oldText: '41' } : { afterLine: 1 }) };
    const error = await toolReply(turn.t, 1, call('missing-version', 'local_project', edit), true);
    expect(error).toMatchObject({ dispatched: false, nextStep: expect.stringMatching(/read.*version/) });
    expect(argsFor('desktop_dsh_tool_result')[0].outcome).not.toBe('unknown');
    expect(argsFor('desktop_harness_local_tool')).toHaveLength(0);
    expect(await toolReply(turn.t, 2, call('read-version', 'local_project', { operation: 'read', path: edit.path })))
      .toMatchObject({ content: '41', version: 'v1' });
    await complete(turn, 3, '已读取当前版本。');
  });

  it('allows inspection after a confirmed local timeout without replaying the stopped command', async () => {
    nativePermission = 'full'; workspacePath = directory; projectHooksEnabled = true;
    await writeFile(join(directory, 'value.txt'), '41');
    await renderRuntime('chat');
    const turn = await start('检查项目输出。');
    const args = { operation: 'run', command: '__fixture_stopped' };
    const stopped = await toolReply(turn.t, 1, call('limited', 'local_project', args), true);
    expect(stopped).toMatchObject({ code: 'TOOL_TIMEOUT', executionConfirmedStopped: true, hint: expect.stringContaining('核对') });
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('outcome');
    const repeat = await toolReply(turn.t, 2, call('repeat', 'local_project', { ...args, timeoutMs: 90000 }), true);
    expect(repeat).toMatchObject({ dispatched: false });
    expect(argsFor('desktop_harness_local_tool')).toHaveLength(1);
    expect(await toolReply(turn.t, 3, call('inspect', 'local_project', { operation: 'read', path: 'value.txt' })))
      .toMatchObject({ content: '41' });
    await complete(turn, 4, '命令超时，已核对现有文件内容为 41。');
  });

  it('forwards an actual dispatched Native project timeout as authoritative unknown', async () => {
    nativePermission = 'full'; workspacePath = directory;
    await renderRuntime('chat');
    const turn = await start('运行项目检查并核对结果。');
    await toolReply(turn.t, 1, call('discover-runner', 'search_tools', { query: 'local_project' }));
    const output = await toolReply(turn.t, 2, call('timed-command', 'local_project', { operation: 'run', command: '__fixture_timeout' }), true);
    expect(output).toMatchObject({ timedOut: true, exitCode: null });
    expect(argsFor('desktop_dsh_tool_result').find(row => row.callId === 'timed-command')).toMatchObject({ isError: true, outcome: 'unknown' });
    await act(async () => { finish(turn.t, 3, '原操作结果尚未确认，请先查询。'); await turn.done; });
    expect(turns).toHaveLength(1);
    expect(persisted(turn.t.conversationId)[0].status).toBe('error');
  });

  it('gives the missing project command receipt to the model without replay', async () => {
    nativePermission = 'full'; workspacePath = directory;
    await renderRuntime('chat');
    const turn = await start('阅读网页并检查项目脚本结果。');
    await toolReply(turn.t, 1, call('source', 'web_fetch', { url: 'https://example.org/doc' }));
    await toolReply(turn.t, 2, call('uncertain', 'local_project', { operation: 'run', command: '__fixture_timeout' }), true);
    await diagnose(turn, () => turn.t.native.reject(new Error('操作的结果尚未确认')));
    expect(turns).toHaveLength(2);
    expect(persisted(turn.t.conversationId)[0].status).toBe('error');
  });

  it('quarantines a dispatched SSH invocation when the Native receive reply is lost', async () => {
    nativePermission = 'full'; workspacePath = directory;
    await renderRuntime('chat');
    const turn = await start('核对已授权的远端服务状态。');
    await toolReply(turn.t, 1, call('discover-runner', 'search_tools', { query: 'local_project' }));
    const output = await toolReply(turn.t, 2, call('lost-ssh', 'local_project', { operation: 'ssh', command: '__fixture_lost_reply', ssh: { host: 'fixture.invalid' } }), true);
    expect(output).toMatchObject({ code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true });
    expect(argsFor('desktop_dsh_tool_result').find(row => row.callId === 'lost-ssh')).toMatchObject({ isError: true, outcome: 'unknown' });
    await act(async () => { finish(turn.t, 3, '原渠道结果未知，没有重新发送命令。'); await turn.done; });
    expect(turns).toHaveLength(1);
    expect(persisted(turn.t.conversationId)[0].status).toBe('error');
  });

  async function interruptedSession(profile: 'chat' | 'canvas', ask = false) {
    canvasTarget = profile === 'canvas' ? 'original-canvas' : undefined;
    await renderRuntime(profile);
    const id = hook.activeConversationId;
    await act(async () => { await hook.newConversation(); });
    const row = { conversationId: id, status: 'streaming', createdAt: Date.now() } as const;
    messages.set('prior-user', { ...row, attachments: [], toolCalls: [], id: 'prior-user', role: 'user', status: 'completed', content: 'Explain the color blue.' });
    messages.set('prior-assistant', { ...row, attachments: [], toolCalls: [], id: 'prior-assistant', role: 'assistant', content: '', dshTurnId: 'original',
      thinkingSteps: [{ id: 'processing', type: 'context', title: '处理任务', status: 'running' }] });
    const binding = { runId: 'original', userId: 'prior-user', assistantId: 'prior-assistant',
      accountId: 'a'.repeat(64), model: 'fixture', profile, canvasId: canvasTarget, permission: 'workspace',
      approval: 'auto', preferences: defaultWorkspacePreferences, projectRevision: 'fixture-project', ask: false } as const;
    saveResumeBinding(id, binding);
    const candidate = { runId: 'original', accountId: binding.accountId, ask, continuation: 'Official continuation text.' };
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => cmd === 'desktop_dsh_resume_candidate' ? candidate : previous(cmd, args));
    return { id, candidate };
  }

  it('records the scoped renderer failure even with an unsettled action and never retries that action', async () => {
    const { id } = await interruptedSession('chat');
    const reply = messages.get('prior-assistant')!;
    reply.toolCalls.push({ id: 'uncertain', messageId: reply.id, toolName: 'generate_image_variants',
      status: 'running', argumentsJson: '{}', createdAt: Date.now() });
    const previous = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (command, args) => {
      if (command !== 'desktop_dsh_renderer_exit') return previous(command, args);
      expect(args).toEqual({ conversationId: id, runId: 'original' });
      return 'out_of_memory';
    });
    await act(async () => { await hook.selectConversation(id); });
    const recovered = hook.messages[hook.messages.length - 1];
    expect(recovered.thinkingSteps?.some(step => step.detail?.includes('内存不足'))).toBe(true);
    expect(recovered.content).toContain('暂停');
    expect(recovered.content).toContain('核对');
    expect(recovered.status).toBe('cancelled');
    expect(JSON.parse(recovered.toolCalls[0].resultJson!)).toMatchObject({ outcomeUnknown: true });
    expect(argsFor('desktop_dsh_turn')).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    await act(async () => { await hook.newConversation(); await hook.selectConversation(id); });
    expect(argsFor('desktop_dsh_renderer_exit')).toHaveLength(1);
    expect(hook.messages[hook.messages.length - 1]?.content).toBe(recovered.content);
  });

  it('continues from a native read checkpoint once after an OOM, with the interruption reason in model context', async () => {
    const { id, candidate } = await interruptedSession('chat');
    const reply = messages.get('prior-assistant')!;
    reply.toolCalls.push({ id: 'read-first', messageId: reply.id, toolName: 'read', argumentsJson: '{}',
      resultJson: '{"ok":true}', status: 'completed', createdAt: Date.now() });
    const previous = ipc.getMockImplementation()!;
    let reads = 0;
    ipc.mockImplementation(async (command, args) => {
      if (command === 'desktop_dsh_renderer_exit') return 'out_of_memory';
      if (command === 'desktop_dsh_resume_candidate' && !reads++) {
        return { runId: candidate.runId, accountId: candidate.accountId, pending: true, rendererDraining: true };
      }
      return previous(command, args);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => { await hook.selectConversation(id); });
      expect(turns).toHaveLength(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(reads).toBe(2);
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      expect(argsFor('desktop_dsh_turn')[0]).toMatchObject({ autoResumeRunId: candidate.runId });
      expect(JSON.stringify(turns[0].request.messages)).toContain('内存不足');
      expect(execute).not.toHaveBeenCalled();
      await act(async () => { finish(turns[0], 1, 'Read completed.'); });
    } finally { vi.useRealTimers(); }
  });

  it.each(['succeeded', 'stop', 'changed'] as const)('queries the original pending task on reopen without posting again (%s)', async mode => {
    const { id, candidate } = await interruptedSession('chat');
    const previous = ipc.getMockImplementation()!;
    let lookups = 0;
    ipc.mockImplementation(async (command, args) => {
      if (command !== 'desktop_dsh_resume_candidate') return previous(command, args);
      expect(args).toEqual({ conversationId: id, runId: candidate.runId });
      const identity = { runId: candidate.runId, accountId: candidate.accountId };
      if (++lookups === 1) return { ...identity, pending: true, retryAfterMs: 4_000 };
      return mode === 'changed' ? candidate : { ...identity, completedText: 'Blue is a color.' };
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => { await hook.selectConversation(id); });
      expect(hook.busy && hook.stoppable).toBe(true);
      expect(hook.messages.slice(-1)[0]?.status).toBe('streaming');
      expect(hook.reconnectLabels.get('prior-assistant')).toContain('原任务');
      if (mode === 'stop') await act(async () => { await hook.stop(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(3_999); });
      expect(lookups).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(lookups).toBe(mode === 'stop' ? 1 : 2);
      expect(hook.busy).toBe(false);
      expect(persisted(id)).toMatchObject([{ id: 'prior-assistant', status: mode === 'succeeded' ? 'completed' : 'cancelled' }]);
      expect(argsFor('desktop_dsh_turn')).toHaveLength(0);
      expect(execute).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(['chat', 'canvas'] as const)('continues an interrupted %s from history once, with a new run and a pinned account', async profile => {
    const { id, candidate } = await interruptedSession(profile, profile === 'canvas');
    if (profile === 'chat') {
      await act(async () => { root!.render(null); });
      writeActiveChatConversationId(id);
      await renderRuntime(profile);
    } else await act(async () => { await hook.selectConversation(id); });
    if (candidate.ask) {
      expect(turns).toHaveLength(0);
      expect(readResumeBinding(id, 'original')?.ask).toBe(true);
      const approve = hook.resumePrompt!;
      await act(async () => { approve(true); approve(true); });
    }
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const [turn] = turns;
    expect(turn.request.requestId).not.toBe('original');
    expect(argsFor('desktop_dsh_turn')[0]).toMatchObject({ autoResumeRunId: 'original', expectedWalletAccount: candidate.accountId,
      expectedContextAccountKey: candidate.accountId });
    const context = JSON.stringify(turn.request.messages);
    expect(context).toContain('Explain the color blue.');
    expect(context).toContain(candidate.continuation);
    expect(hook.canInsertIntoActiveTurn).toBe(true);
    expect(readResumeBinding(id, turn.request.requestId)).toMatchObject({ ask: false, profile, model: 'fixture' });
    await act(async () => { finish(turn, 1, 'Blue is a color.'); });
    expect(persisted(id)).toMatchObject([{ id: 'prior-assistant', status: 'cancelled' }, { status: 'completed' }]);
    expect(readResumeBinding(id, turn.request.requestId)).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['text', 'prior-tool', 'delivery', 'wrong-user', 'wrong-account'] as const)(
    'only restores a verified plain-text receipt in place without dispatching a new turn (%s)', async mode => {
      const { id, candidate } = await interruptedSession('chat');
      const previous = ipc.getMockImplementation()!;
      const completedText = mode === 'delivery' ? '已保存报告.pdf。' : 'Blue is a color.';
      ipc.mockImplementation(async (cmd, args) => cmd === 'desktop_dsh_resume_candidate'
        ? { runId: candidate.runId, accountId: mode === 'wrong-account' ? 'b'.repeat(64) : candidate.accountId, completedText }
        : previous(cmd, args));
      if (mode === 'delivery') messages.get('prior-user')!.content = '帮我生成报告.pdf';
      if (mode === 'wrong-user') messages.get('prior-user')!.id = 'other-user';
      if (mode === 'prior-tool') messages.get('prior-assistant')!.toolCalls.push({ id: 'tool', status: 'completed',
        toolName: 'read', argumentsJson: '{}', messageId: 'prior-assistant', createdAt: Date.now() });
      await act(async () => { await hook.selectConversation(id); });
      expect(persisted(id)).toMatchObject([{ id: 'prior-assistant', dshTurnId: 'original',
        status: mode === 'text' ? 'completed' : 'cancelled', ...(mode === 'text' && { content: completedText }) }]);
      if (mode === 'text') expect(persisted(id)[0].thinkingSteps?.every(step => step.status === 'completed')).toBe(true);
      expect(argsFor('desktop_dsh_turn')).toHaveLength(0);
      expect(execute).not.toHaveBeenCalled();
    });

  it.each(['next-day', 'unknown'] as const)('reopens a background session regardless of marker age without switching conversations (%s)', async age => {
    const { id, candidate } = await interruptedSession('chat');
    if (age === 'next-day') Object.assign(candidate, { startedAt: Date.now() - 86_400_000 });
    const selected = hook.activeConversationId;
    expect(selected).not.toBe(id);
    await act(async () => { root!.render(null); });
    writeActiveChatConversationId(selected);
    await renderRuntime('chat');
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(hook.activeConversationId).toBe(selected);
    expect(argsFor('desktop_dsh_turn')[0]).toMatchObject({ conversationId: id, autoResumeAutomatic: true, autoResumeRunId: 'original' });
    expect(JSON.stringify(turns[0].request.messages)).toContain('Explain the color blue.');
    await act(async () => { finish(turns[0], 1, 'Blue is a color.'); });
    expect(hook.activeConversationId).toBe(selected);
    expect(readResumeBinding(id, 'original')).toBeUndefined();
    expect(hook.messages.some(item => item.conversationId === id)).toBe(false);
  });

  it('keeps a DSH confirmation pending without a POST and continues with the same context on demand', async () => {
    const { id, candidate } = await interruptedSession('chat', true);
    await act(async () => { await hook.selectConversation(id); });
    expect(turns).toHaveLength(0);
    expect(persisted(id)[0]).toMatchObject({ status: 'cancelled', content: expect.stringContaining('暂停') });
    expect(readResumeBinding(id, candidate.runId)?.ask).toBe(true);
    // A later stable launch must not silently accept the previous prompt.
    await act(async () => { root!.render(null); });
    candidate.ask = false;
    writeActiveChatConversationId(id);
    await renderRuntime('chat');
    await vi.waitFor(() => expect(hook.resumePrompt).toBeTypeOf('function'));
    expect(turns).toHaveLength(0);
    await act(async () => { hook.resumePrompt!(true); });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(argsFor('desktop_dsh_turn')[0].autoResumeAutomatic).toBeUndefined();
    expect(JSON.stringify(turns[0].request.messages)).toContain('Explain the color blue.');
    await act(async () => { finish(turns[0], 1, 'Blue is a color.'); });
  });

  it('retains the running marker on desktop pagehide without cancelling the original provider', async () => {
    await renderRuntime('chat');
    const turn = await start('Explain the color blue.');
    await act(async () => { window.dispatchEvent(new Event('pagehide')); await turn.done; });
    expect(readResumeBinding(turn.t.conversationId, turn.t.request.requestId)).toBeDefined();
    expect(argsFor('desktop_dsh_cancel')).toHaveLength(0);
    expect(persisted(turn.t.conversationId)[0].status).toBe('streaming');
  });

  it.each(['account', 'canvas', 'permission', 'cancelled', 'unknown', 'later-message', 'decline', 'late-message'] as const)(
    'does not auto-resume an ineligible session (%s)', async mode => {
      const { id, candidate } = await interruptedSession('canvas', mode === 'decline' || mode === 'late-message');
      const reply = messages.get('prior-assistant')!;
      if (mode === 'account') candidate.accountId = 'b'.repeat(64);
      if (mode === 'canvas') canvasTarget = 'different-canvas';
      if (mode === 'permission') nativePermission = 'full';
      if (mode === 'cancelled') reply.status = 'cancelled';
      if (mode === 'unknown') reply.toolCalls.push({ id: 'pending-write', messageId: reply.id, toolName: 'write',
        argumentsJson: '{}', createdAt: Date.now(), status: 'running' });
      if (mode === 'later-message') messages.set('later', { ...reply, id: 'later', status: 'completed', dshTurnId: undefined });
      await act(async () => { await hook.selectConversation(id); });
      if (mode === 'decline') {
        await act(async () => { hook.resumePrompt!(false); });
        expect(readResumeBinding(id, 'original')).toBeUndefined();
      }
      if (mode === 'late-message') {
        messages.set('other', { ...reply, id: 'other', status: 'completed', dshTurnId: undefined });
        await act(async () => { hook.resumePrompt!(true); });
      }
      expect(hook.resumePrompt).toBeNull();
      expect(turns).toHaveLength(0);
    });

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
    await act(async () => { reconnect(providerId(first.t, 1), 7, 0); });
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

  it.each(['chat', 'canvas'] as const)('shows six scoped original-task checks and accepts recovery on the same Native request in %s', async profile => {
    await renderRuntime(profile);
    const turn = await start('Hello');
    const messageId = persisted(turn.t.conversationId)[0].id;
    for (const attempt of [1, 3, 6]) {
      await act(async () => { emitStream(providerId(turn.t, 1), { kind: 'status', stage: 'checking_original',
        taskId: 'original-wallet-task', retryAttempt: attempt, retryLimit: 6 }); });
      expect(hook.reconnectLabels.get(messageId)).toBe(`正在查询原任务 ${attempt}/6`);
      expect(hook.messages.find(message => message.id === messageId)?.status).toBe('streaming');
    }
    await act(async () => { emitStream(providerId(turn.t, 2), { kind: 'status', stage: 'checking_original', retryAttempt: 2, retryLimit: 6 }); });
    expect(hook.reconnectLabels.get(messageId)).toBe('正在查询原任务 6/6');
    await complete(turn, 1, '原任务返回的实际结果。');
    expect(hook.reconnectLabels.size).toBe(0);
    expect(turns).toHaveLength(1);
    expect(argsFor('desktop_dsh_tool_result')).toHaveLength(0);
  });

  it.each([
    ['INSUFFICIENT_CREDITS', '请充值后再继续'],
    ['INSUFFICIENT_CREDITS_PENDING：授权钱包余额不足', '请勿重复提交'],
  ])('finalizes a wallet failure without reconnecting or starting a replacement turn: %s', async (error, notice) => {
    const turn = await start('Hello');
    await act(async () => {
      emitStream(providerId(turn.t, 1), { kind: 'status', stage: 'reconnecting', retryAttempt: 1 });
      emitStream(providerId(turn.t, 1), { kind: 'error', error });
      turn.t.native.reject(new Error(error));
      await turn.done;
    });
    const message = persisted(turn.t.conversationId)[0];
    expect(message).toMatchObject({ status: 'error', content: expect.stringContaining('积分不足') });
    expect(message.content).toContain(notice);
    expect(message.content).not.toContain('INSUFFICIENT_CREDITS');
    expect(hook.reconnectLabels.size).toBe(0);
    expect(turns).toHaveLength(1);
  });

  it('keeps visible partial text without acknowledging or replaying an interrupted response', async () => {
    const turn = await start('Hello');
    const error = 'UPSTREAM_PARTIAL_RESPONSE：private-channel-42 HTTP 503';
    await act(async () => {
      emitStream(providerId(turn.t, 1), { kind: 'content_delta', delta: '这是已经显示的部分。' });
      emitStream(providerId(turn.t, 1), { kind: 'error', error });
      turn.t.native.reject(new Error(error));
      await turn.done;
    });
    const [message] = persisted(turn.t.conversationId);
    expect(message).toMatchObject({ status: 'error', content: expect.stringContaining('这是已经显示的部分。') });
    expect(message.content).toContain('模型回复中断，未自动重试');
    expect(JSON.stringify(message)).not.toMatch(/private-channel-42|UPSTREAM_RESULT_UNKNOWN|正在查询原任务/);
    expect(hook.reconnectLabels.size).toBe(0);
    expect(ackIds()).toEqual([]);
    expect(turns).toHaveLength(1);
  });

  it('retains the exhausted original-task check count without starting a renderer model request', async () => {
    const turn = await start('Hello');
    await act(async () => {
      emitStream(providerId(turn.t, 1), { kind: 'status', stage: 'checking_original', taskId: 'original-wallet-task', retryAttempt: 6, retryLimit: 6 });
      emitStream(providerId(turn.t, 1), { kind: 'error', error: 'UPSTREAM_RESULT_UNKNOWN: original result still unknown' });
      turn.t.native.reject(new Error('UPSTREAM_RESULT_UNKNOWN: original result still unknown'));
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'error', content: expect.stringContaining('已查询原任务 6 次，仍未确认结果') });
    expect(persisted(turn.t.conversationId)[0].content).toContain('此前已完成请求的费用见下方');
    expect(persisted(turn.t.conversationId)[0].content).toContain('UPSTREAM_RESULT_UNKNOWN');
    expect(hook.reconnectLabels.size).toBe(0);
    expect(turns).toHaveLength(1);
  });

  it('deduplicates streamed snapshots, round receipts and final IPC by provider ID while retaining each wallet settlement', async () => {
    await renderRuntime('chat');
    const { t, done } = await start('核对工作流信息。');
    const lookup = call('lookup-metering', 'list_workflows', {});
    const first = providerId(t, 1), second = providerId(t, 2);
    await act(async () => {
      emitStream(first, { kind: 'usage', usage: { prompt_tokens: 80, completion_tokens: 1 } });
      emitStream(first, { kind: 'usage', usage: { prompt_tokens: 80, completion_tokens: 4 } });
      t.events.onmessage({ type: 'round', ...scope(t), round: 1, result: {
        requestId: first, content: '', toolCalls: [lookup],
        usage: { prompt_tokens: 80, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 10 },
          walletCharge: { requestId: 'ledger-1', credits: '0.75' } },
      } });
      t.events.onmessage({ type: 'tool', ...scope(t), round: 1, callId: lookup.id, name: lookup.name, arguments: lookup.arguments });
      await vi.waitFor(() => expect(argsFor('desktop_dsh_tool_result')).toHaveLength(1));
    });
    expect(hook.usage).toMatchObject({ inputTokens: 80, outputTokens: 5, settledCredits: '0.75' });
    await act(async () => {
      emitStream(first, { kind: 'usage', usage: { output_tokens: 999 } });
      emitStream(second, { kind: 'usage', usage: { input_tokens: 120, output_tokens: 0 } });
    });
    expect(hook.usage).toMatchObject({ inputTokens: 200, outputTokens: 5 });
    const result = { requestId: second, content: '检查完成。', toolCalls: [], finishReason: 'stop',
      usage: { input_tokens: 120, output_tokens: 9, input_tokens_details: { cached_tokens: 90 },
        walletCharge: { requestId: 'ledger-2', credits: '0.125001' } } };
    await act(async () => {
      t.events.onmessage({ type: 'round', ...scope(t), round: 2, result });
      t.native.resolve(result);
      await done;
    });
    const saved = persisted(t.conversationId)[0].usage;
    expect(saved).toMatchObject({ inputTokens: 200, outputTokens: 14, cachedTokens: 100,
      settledCredits: '0.875001', charges: { 'ledger-1': '0.75', 'ledger-2': '0.125001' } });
    expect(Object.keys(saved!.tokensByRequest!)).toEqual([first, second]);
    expect(hook.usage).toEqual(saved);
  });

  it.each(['status-first', 'control-first'] as const)('rolls back only the unconfirmed provider projection when Native announces a new model task (%s)', async order => {
    await renderRuntime('chat');
    const turn = await start('检查工作流，再给一个普通回答。');
    const kept = call('kept-lookup', 'list_workflows', {});
    await act(async () => {
      turn.t.events.onmessage({ type: 'round', ...scope(turn.t), round: 1, result: {
        requestId: providerId(turn.t, 1), content: '之前已完成的检查。', reasoning: '已确认的上一轮推理。', toolCalls: [kept],
        usage: { walletCharge: { requestId: providerId(turn.t, 1), credits: '0.75' } },
      } });
      turn.t.events.onmessage({ type: 'tool', ...scope(turn.t), round: 1, callId: kept.id, name: kept.name, arguments: kept.arguments });
      await vi.waitFor(() => expect(argsFor('desktop_dsh_tool_result')).toHaveLength(1));
    });
    const messageId = persisted(turn.t.conversationId)[0].id;
    await act(async () => {
      emitStream(providerId(turn.t, 2), { kind: 'content_delta', delta: '旧任务未确认的正文' });
      emitStream(providerId(turn.t, 2), { kind: 'usage', usage: { input_tokens: 333, output_tokens: 100 } });
      emitStream(providerId(turn.t, 2), { kind: 'reasoning_delta', delta: '旧任务未确认的推理' });
      await new Promise(resolve => setTimeout(resolve, 90));
    });
    expect(hook.messages.find(message => message.id === messageId)?.content).toContain('旧任务未确认的正文');
    await act(async () => {
      emitStream(providerId(turn.t, 2), { kind: 'tool_call_delta', toolCall: { index: 0, name: 'create_file',
        argumentsDelta: '{"format":"html","fileName":"old.html","content":"<html>旧任务草稿' } });
    });
    expect(hook.messages.find(message => message.id === messageId)?.htmlDrafts).toMatchObject([{ source: '<html>旧任务草稿' }]);
    await act(async () => {
      emitStream(providerId(turn.t, 2), { kind: 'content_delta', delta: '仍在buffer的旧正文' });
      emitStream(providerId(turn.t, 2), { kind: 'status', stage: 'checking_original', retryAttempt: 6, retryLimit: 6, taskId: 'old-task' });
      emitStream(providerId(turn.t, 1), { kind: 'status', stage: 'model_retry', taskId: 'wrong-provider' });
    });
    expect(hook.messages.find(message => message.id === messageId)?.content).toContain('旧任务未确认的正文');
    expect(hook.reconnectLabels.get(messageId)).toBe('正在查询原任务 6/6');
    await act(async () => {
      const status = () => emitStream(providerId(turn.t, 2), { kind: 'status', stage: 'model_retry', taskId: 'new-task' });
      const control = () => turn.t.events.onmessage({ type: 'provider_retry', ...scope(turn.t), round: 2, retry: {
        source: 'dsh-native', code: 'UPSTREAM_RESULT_UNKNOWN', providerRequestId: providerId(turn.t, 2), taskId: 'old-task', queries: 6, retry: 1,
      } });
      if (order === 'status-first') { status(); control(); }
      else { control(); await Promise.resolve(); status(); }
    });
    expect(hook.reconnectLabels.get(messageId)).toBe('重新请求模型');
    const reset = hook.messages.find(message => message.id === messageId)!;
    expect(reset.content).not.toContain('旧任务');
    expect(reset.reasoning).toBe('已确认的上一轮推理。');
    expect(reset.htmlDrafts).toBeUndefined();
    expect(reset.thinkingSteps?.some(step => step.id.endsWith(':tool-0'))).toBe(false);
    expect(reset.toolCalls).toMatchObject([{ toolName: kept.name, status: 'completed' }]);
    expect(reset.usage).toMatchObject({ settledCredits: '0.75', charges: { [providerId(turn.t, 1)]: '0.75' } });
    expect(Object.keys(reset.usage!.tokensByRequest!)).toEqual([providerId(turn.t, 1)]);
    expect(reset.usage?.inputTokens).toBeUndefined();
    expect(reset.thinkingSteps).toContainEqual(expect.objectContaining({ title: '任务进展', detail: '之前已完成的检查。' }));
    await act(async () => {
      emitStream(providerId(turn.t, 3), { kind: 'content_delta', delta: '新任务正文' });
      emitStream(providerId(turn.t, 3), { kind: 'reasoning_delta', delta: '新任务推理' });
      emitStream(providerId(turn.t, 2), { kind: 'content_delta', delta: '迟到的旧任务正文' });
      await new Promise(resolve => setTimeout(resolve, 90));
    });
    expect(hook.messages.find(message => message.id === messageId)?.content).toBe('新任务正文');
    expect(hook.messages.find(message => message.id === messageId)?.reasoning).not.toContain('旧任务');
    await complete(turn, 3, '新任务的实际结果。');
    expect(ackIds()).toEqual([providerId(turn.t, 1), providerId(turn.t, 3)]);
    expect(turns).toHaveLength(1);
    expect(nativeCalls('run_command')).toHaveLength(0);
  });

  it('clears original-task lookup progress on user stop and ignores late recovery events', async () => {
    const turn = await start('Hello');
    const messageId = persisted(turn.t.conversationId)[0].id;
    await act(async () => { emitStream(providerId(turn.t, 1), { kind: 'status', stage: 'checking_original', retryAttempt: 2, retryLimit: 6 }); });
    expect(hook.reconnectLabels.get(messageId)).toBe('正在查询原任务 2/6');
    await act(async () => {
      await hook.stop();
      emitStream(providerId(turn.t, 1), { kind: 'status', stage: 'model_retry', taskId: 'late-task' });
      emitStream(providerId(turn.t, 1), { kind: 'status', stage: 'checking_original', retryAttempt: 6, retryLimit: 6 });
      turn.t.native.reject(new Error('Agent 请求已取消')); await turn.done;
    });
    expect(hook.reconnectLabels.size).toBe(0);
    expect(persisted(turn.t.conversationId)[0].status).toBe('cancelled');
    expect(turns).toHaveLength(1);
  });

  it.each([
    ['UPSTREAM_RESULT_UNKNOWN: original task remains unknown', 'UPSTREAM_RESULT_UNKNOWN'],
    ['UPSTREAM_PARTIAL_RESPONSE: connection reset', '模型回复中断，未自动重试'],
  ])('does not synthesize a new model request with saved evidence and a failed tool after %s', async (error, expected) => {
    await renderRuntime('chat');
    const file: PendingChatAttachment = { id: 'research-notes', type: 'file', path: 'C:/fixture/notes.txt', mimeType: 'text/plain' };
    const turn = await start('分析这份记录，再核对公开来源。', [file]);
    await toolReply(turn.t, 1, call('reader-lookup', 'search_tools', { query: 'read_chat_attachment' }));
    await toolReply(turn.t, 2, call('read-saved', 'read_chat_attachment', { attachmentId: file.id }));
    nativeCommandResult = { cwd: directory, kind: 'foreground', exitCode: 2, timedOut: false, aborted: false,
      stdout: { text: '', truncated: false }, stderr: { text: 'SyntaxError: fixture', truncated: false } };
    await toolReply(turn.t, 3, call('known-failed-check', 'run_command', { command: 'python bad.py', description: 'Check saved evidence' }), true);
    const boundary = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args = {}) => {
      if (cmd === 'desktop_dsh_turn' && !String((args.request as { requestId?: string })?.requestId).startsWith('chat-intent-')) {
        throw new Error('UPSTREAM_RESULT_UNKNOWN: unexpected renderer model request');
      }
      return boundary(cmd, args);
    });
    await act(async () => {
      if (error.startsWith('UPSTREAM_RESULT_UNKNOWN')) {
        emitStream(providerId(turn.t, 4), { kind: 'status', stage: 'checking_original', retryAttempt: 6, retryLimit: 6, taskId: 'unconfirmed-task' });
      }
      turn.t.native.reject(new Error(error));
      await turn.done;
    });
    const modelInvocations = argsFor('desktop_dsh_turn').filter(args => !String((args.request as DshTurnRequest).requestId).startsWith('chat-intent-'));
    expect(modelInvocations).toHaveLength(1);
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'error', content: expect.stringContaining(expected) });
    expect(argsFor('chat_read_attachment_page')).toHaveLength(4);
  });

  it.each(['chat', 'canvas'] as const)('keeps Forma out of ordinary modeling and discovery in %s', async profile => {
    await renderRuntime(profile);
    const turn = await start('帮我建模一个充电宝。');
    expect(turn.t.request.tools).not.toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'create_forma_model' }) }));
    const discovery = await toolReply(turn.t, 1, call('find', 'search_tools', { query: 'create_forma_model' }));
    expect(discovery).not.toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: 'create_forma_model' })]) });
    await complete(turn, 2, '暂未完成。');
    expect(argsFor('chat_forma_model')).toEqual([]);
  });

  it.each(['chat', 'canvas'] as const)('builds from real image parts and revises the same local model in %s', async profile => {
    withRhinoBridge = true;
    await renderRuntime(profile);
    const first = await start('请用 Forma 根据这张参考图建模，做一个法兰模型。', [{ id: 'flange-ref', type: 'image', path: 'reference.png', mimeType: 'image/png' }]);
    if (profile === 'chat') {
      const system = first.t.request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
      expect(system).toContain('create_forma_model');
      expect(system).toContain('每批预览');
      expect(system).not.toMatch(/Blender|PPTX|samplingMode|插件草稿/);
    }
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
    const next = await start('用 Forma 把孔径加大一点。');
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
    const turn = await start('用 Forma 建模一个法兰。');
    const receipt = await toolReply(turn.t, 1, call('build', 'create_forma_model', { operation: 'build', code: formaSource }));
    expect(receipt).toMatchObject({ files: [expect.objectContaining({ format: 'glb' })], imageCount: 0 });
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('observationImages');
    await act(async () => { finish(turn.t, 2, '模型及预览均已核对。'); await turn.done; });
    expect(persisted(turn.t.conversationId)[0].content).toContain('视觉自检尚未完成');
    expect(argsFor('chat_forma_model')).toHaveLength(1);
  });

  it('reads a historical revision in read-only mode without issuing a new file or demanding a build', async () => {
    const original = await start('请用 Forma 建模一个法兰。');
    await toolReply(original.t, 1, call('create', 'create_forma_model', { operation: 'build', code: formaSource }));
    await complete(original, 2, '法兰模型已完成。');
    nativePermission = 'read_only';
    const inspect = await start('用 Forma 只读，解释上次法兰的孔径。');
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

  it('resends the actual Blender reference in a fresh request after HTTP 400, without a recovery dialog', async () => {
    routeVision = true;
    await renderRuntime('chat');
    const first = await start('帮我建模这个鼠标 调用blender', [{ id: 'ref', type: 'image', path: 'ref.png' }]);
    await act(async () => { first.t.native.reject(new Error('HTTP 400')); await first.done; });
    const [failed] = persisted(first.t.conversationId);
    expect(failed.status).toBe('error');
    expect(turns).toHaveLength(1);
    let pending!: Promise<boolean>;
    const prompt = vi.fn(async () => false);
    await act(async () => {
      pending = hook.retryLast(failed.id, prompt);
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    expect(prompt).not.toHaveBeenCalled();
    expect(turns[1].request.requestId).not.toBe(first.t.request.requestId);
    for (const turn of turns) {
      const parts = turn.request.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
      expect(parts).toContainEqual(expect.objectContaining({ type: 'image_url', image_url: { url: png, detail: 'high' } }));
    }
    await act(async () => { finish(turns[1], 1, '已收到参考图。'); expect(await pending).toBe(true); });
  });

  it('retains a required modeling reference for retry on a vision route without dispatching text alone', async () => {
    routeVision = false;
    await renderRuntime('chat');
    await act(async () => {
      await hook.sendMessage('请按图用 Blender 建模。', [{ id: 'ref', type: 'image', path: 'ref.png' }]);
    });
    expect(turns).toHaveLength(0);
    expect(hook.messages.some(m => m.role === 'user' && m.attachments.length === 1)).toBe(true);
    expect(hook.messages[hook.messages.length - 1]).toMatchObject({ status: 'error', content: expect.stringContaining('图片输入') });
  });

  it('lets the next model round inspect the final PNG before accepting finish_task', async () => {
    const turn = await start('用 Forma 按这张参考图建模。', [{ id: 'ref', type: 'image', path: 'ref.png' }]);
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
    const turn = await start('帮我用 Forma 建模一个法兰。');
    await act(async () => { finish(turn.t, 1, '模型已完成。'); await vi.waitFor(() => expect(turns).toHaveLength(2)); });
    await act(async () => { finish(turns[1], 1, '已生成模型。'); await turn.done; });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'error', content: expect.stringContaining('没有收到模型构建回执') });
    expect(argsFor('chat_forma_model')).toEqual([]);
  });

  it('narrows the schema in read-only mode and rejects host identity in model arguments', async () => {
    nativePermission = 'read_only';
    const turn = await start('只读，查看 Forma 模型。');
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
    const turn = await start('帮我用 Forma 建模一个法兰。');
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
    expect(turn.t.request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')).toContain('每批预览');
    expect(turn.t.request.tools).not.toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'create_forma_model' }) }));
    await complete(turn, 1, '需要指定软件的执行环境。');
  });

  it('routes Blender animation through local review and delivery even without a bound project', async () => {
    routeVision = true;
    await renderRuntime('chat');
    const turn = await start('用 Blender 制作产品动画并导出 MP4，不要调用云端。');
    const system = turn.t.request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    expect(system).toContain('read_image');
    expect(system).toContain('关键帧');
    expect(system).toContain('ffprobe');
    expect(system).toContain('每批预览');
    const names = turn.t.request.tools.map(tool => (tool.function as { name: string }).name);
    expect(names).toContain('blender_environment');
    for (const name of ['generate_image', 'generate_video', 'enhance_video', 'create_forma_model', 'blender_review_render']) {
      expect(names).not.toContain(name);
    }
    const found = await toolReply(turn.t, 1, call('find-cloud', 'search_tools', { query: 'generate_video' }));
    expect(found).not.toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: 'generate_video' })]) });
    await complete(turn, 2, '尚未渲染。');
  });

  it.each([true, false])('reviews legacy Blender renders only with a project and vision (%s)', async supportsVision => {
    routeVision = supportsVision;
    workspacePath = directory;
    await renderRuntime('chat');
    const turn = await start('用 Blender 创建可编辑的三维装配模型。');
    const system = turn.t.request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    expect(system).toContain('装配基准');
    expect(system).toContain('只描述工具实际返回的结果和已查看的画面');
    expect(system).not.toContain('ffprobe');
    const names = turn.t.request.tools.map(tool => (tool.function as { name: string }).name);
    expect(names.includes('blender_review_render')).toBe(supportsVision);
    expect(system.includes('blender_review_render')).toBe(supportsVision);
    await complete(turn, 1, '暂未渲染。');
  });

  it.each(['matched', 'unrelated', 'host-error'])('keeps Blender preview preflight separate from later native evidence (%s)', async mode => {
    routeVision = true;
    workspacePath = directory;
    const boundary = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd === 'desktop_harness_blender_previews') throw new Error('预览读取失败');
      return boundary(cmd, args);
    });
    await renderRuntime('chat');
    const turn = await start('用 Blender 建模，检查侧面轮廓并交付工程文件。');
    const rejected = await toolReply(turn.t, 1, call('review', 'blender_review_render', {
      names: mode === 'host-error' ? ['side.png'] : 'side.png',
    }), true);
    if (mode === 'host-error') {
      expect(rejected).toEqual({ error: '预览读取失败' });
    } else {
      expect(rejected).toMatchObject({ dispatched: false, outcome: 'needs_adjustment' });
      expect(argsFor('desktop_harness_blender_previews')).toHaveLength(0);
    }
    await toolReply(turn.t, 2, call('preview', 'read_image', { file_path: mode === 'unrelated' ? 'render/top.png' : 'render/side.png' }));
    expect(argsFor('desktop_dsh_tool_result')[1]).toMatchObject({ observationImages: [renderedPng] });
    await toolReply(turn.t, 3, call('deliver', 'present', { files: [{ path: 'C:/workspace/scene.blend' }] }));
    const summary = '已检查侧面并交付工程文件。';
    const report = await toolReply(turn.t, 4, call('finish', 'finish_task', { summary })) as { summary: string };
    if (mode === 'matched') expect(report).toEqual({ summary });
    else expect(report.summary).not.toBe(summary);
    expect(JSON.parse([...toolRows.values()].find(row => row.toolName === 'finish_task')!.resultJson!)).toMatchObject({ incomplete: mode !== 'matched' });
    await act(async () => {
      turn.t.events.onmessage({ type: 'local_done', ...scope(turn.t), round: 4, summary: report.summary });
      turn.t.native.resolve({ requestId: providerId(turn.t, 4), content: report.summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    expect(nativeCalls('run_command')).toHaveLength(0);
    expect(nativeCalls('present')).toHaveLength(1);
  });

  it('can inspect eight successive single-view Blender revisions without replaying the same receipt', async () => {
    routeVision = true;
    workspacePath = directory;
    await renderRuntime('chat');
    const boundary = ipc.getMockImplementation()!;
    let version = 0;
    ipc.mockImplementation(async (cmd, args = {}) => {
      if (cmd === 'desktop_harness_blender_previews') return [
        { id: 'render-' + version + ':blender:0', name: 'side.png', imageData: renderedPng },
      ];
      return boundary(cmd, args);
    });
    const turn = await start('用 Blender 建模，检查侧面轮廓。');
    const review = (round: number, error = false) =>
      toolReply(turn.t, round, call('review-' + round, 'blender_review_render', {}), error);
    for (version = 0; version < 8; version++) {
      expect(await review(version + 1)).toMatchObject({
        imageCount: 1, source: 'blender-render', names: ['side.png'], remainingImages: 7 - version,
      });
    }
    expect(await review(9, true)).toMatchObject({ error: expect.stringContaining('额度不足') });
    const replies = argsFor('desktop_dsh_tool_result');
    expect(replies.filter(reply => reply.observationImages)).toHaveLength(8);
    expect(JSON.stringify(persisted(turn.t.conversationId))).not.toContain(renderedPng);
    await complete(turn, 10, '已核对当前视角。');
  });

  it('keeps public preview notes on Blender continuations without requiring Blender-specific receipts or extra calls', async () => {
    await renderRuntime('chat');
    const turn = await start('请用 Blender 建模一盏台灯。');
    const note = '我会从侧面检查灯罩和支架是否相互遮挡。';
    await toolReply(turn.t, 1, call('find-render', 'search_tools', { query: 'run_command' }), false, note);
    const result = await complete(turn, 2, '还没有渲染。');
    expect(result.thinkingSteps).toContainEqual(expect.objectContaining({ type: 'progress', detail: note }));
    const follow = await start('继续');
    const system = follow.t.request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    expect(system).toContain('每批预览');
    expect(system).toContain('文件核验结果');
    expect(system).toContain('先用副本试验');
    expect(system).not.toContain('装配基准');
    await act(async () => { finish(follow.t, 1, '暂未渲染。'); await follow.done; });
    expect(turns).toHaveLength(2);
  });

  it('does not introduce Blender rendering instructions for a tutorial question', async () => {
    await renderRuntime('chat');
    const turn = await start('如何用 Blender 制作动画？只讲思路。');
    const system = turn.t.request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    expect(system).not.toMatch(/blender_review_render|ffprobe|关键帧|核实过的文件路径|每批预览/);
    await complete(turn, 1, '这里可以按时间轴安排镜头。');
    const follow = await start('继续');
    expect(follow.t.request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')).not.toContain('每批预览');
    await act(async () => { finish(follow.t, 1, '下面解释关键帧。'); await follow.done; });
  });

  it('records MCP isError receipts and returns them to the model without replaying the tool', async () => {
    nativePermission = 'full';
    mcpNames = ['mcp__studio__validate'];
    await renderRuntime('chat');
    const turn = await start('检查当前工作件。');
    const result = await toolReply(turn.t, 1, call('verify', mcpNames[0], {}), true);
    expect(result).toMatchObject({ isError: true, failureGuidance: { kind: 'inspect_read' } });
    await act(async () => { finish(turn.t, 2, '工作件检查未通过。'); await turn.done; });
    expect(persisted(turn.t.conversationId)[0].toolCalls[0].status).toBe('error');
    expect(turns).toHaveLength(1);
  });

  it.each([true, false])('sends MCP pixels only to vision routes and keeps them out of stored tool output (%s)', async vision => {
    nativePermission = 'full';
    routeVision = vision;
    const name = 'mcp__studio__render';
    mcpNames = [name];
    await renderRuntime('chat');
    const turn = await start('Inspect the current studio scene.');
    const result = await toolReply(turn.t, 1, call('views', name, {}));
    expect(result).toMatchObject({ text: 'Three views', imageCount: vision ? 3 : 0 });
    expect(JSON.stringify(result)).not.toContain('base64');
    expect(JSON.stringify([...toolRows.values()])).not.toContain('base64');
    expect(argsFor('desktop_dsh_tool_result')[0].observationImages).toEqual(vision ? [png, png, png] : undefined);
    await complete(turn, 2, 'Scene checked.');
  });

  it('offers the requested Figma plugin manager in Full chat and discovers its MCP only on a new authorized turn', async () => {
    nativePermission = 'full'; figmaManagerEnabled = true;
    await renderRuntime('chat');
    const turn = await start('帮我安装 dsh-figma-mcp@1.0.0');
    const name = 'plugin_manager';
    expect(JSON.stringify(turn.t.request.tools)).toContain(name);
    expect(JSON.stringify(turn.t.request.tools)).toContain('connect_mcp_server');
    expect(await toolReply(turn.t, 1, call('list', name, { action: 'list_bundles' }))).toMatchObject({ bundles: [] });
    expect(await toolReply(turn.t, 2, call('install', name, { action: 'install_bundle', target: 'dsh-figma-mcp@1.0.0' })))
      .toMatchObject({ application: 'applied' });
    expect(confirmFullPermission).not.toHaveBeenCalled();
    await complete(turn, 3, '请到 DSH 设置完成 OAuth。');
    const who = 'mcp__figma__whoami';
    mcpNames = [who];
    const verify = await start('我授权了，请只读验证 Figma 是否已连接。');
    await toolReply(verify.t, 1, call('find', 'search_tools', { query: who }));
    expect(await toolReply(verify.t, 2, call('verify', who, {}))).toMatchObject({ connected: true });
    await act(async () => { finish(verify.t, 3, '已连接。'); await verify.done; });
  });

  it('adds a requested MCP server directly in Full access and rechecks after a downgrade', async () => {
    nativePermission = 'full';
    await renderRuntime('chat');
    const turn = await start('帮我接一下figma 的mcp');
    const name = 'connect_mcp_server';
    const args = { name: 'figma', preset: 'figma' };
    const found = await toolReply(turn.t, 1, call('find-connect', 'search_tools', { query: name }));
    expect(found).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name })]) });
    expect(await toolReply(turn.t, 2, call('add', name, args))).toMatchObject({ connected: true, toolCount: 3 });
    nativePermission = 'workspace';
    await toolReply(turn.t, 3, call('add-again', name, args), true);
    expect(argsFor('desktop_harness_capability').filter(row => (row.request as { operation: string }).operation === 'mcp_connect')).toHaveLength(1);
    expect(confirmFullPermission).not.toHaveBeenCalled();
    await complete(turn, 4, '已连接。');
  });

  it('finds and runs Blender tools when the connected catalog exceeds the wallet limit', async () => {
    nativePermission = 'full';
    mcpNames = Array.from({ length: 120 }, (_, i) => 'mcp__fixture__tool_' + i);
    const name = 'mcp__blender__get_scene_info';
    mcpNames.push(name);
    await renderRuntime('chat');
    const turn = await start('请用 Blender MCP 查看场景。');
    expect(JSON.stringify(turn.t.request.tools)).toContain('connect_mcp_server');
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

  it('settles invalid desktop arguments locally and routes only the corrected read in the same turn', async () => {
    nativePermission = 'workspace';
    const boundary = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd === 'desktop_harness_computer_available') return true;
      if (cmd === 'desktop_harness_local_tool' && args?.tool === 'desktop_control') return { apps: [] };
      return boundary(cmd, args);
    });
    await renderRuntime('chat');
    const turn = await start('查看电脑当前运行的应用。');
    for (const [i, args] of [{ operation: 'click' }, { operation: 'list_apps', typo: 1 }, { operation: 'observe' }].entries()) {
      const result = await toolReply(turn.t, i + 1, call('invalid-' + i, 'desktop_control', args), true);
      expect(result).toMatchObject({ dispatched: false, nextStep: expect.stringContaining('desktop_control') });
      expect(argsFor('desktop_dsh_tool_result')[i]).not.toHaveProperty('outcome');
    }
    expect(argsFor('desktop_harness_local_tool')).toHaveLength(0);
    expect(argsFor('desktop_dsh_cancel')).toHaveLength(0);
    expect(confirmFullPermission).not.toHaveBeenCalled();
    const args = { operation: 'list_apps' };
    await toolReply(turn.t, 4, call('valid-read', 'desktop_control', args));
    expect(argsFor('desktop_harness_local_tool')).toEqual([expect.objectContaining({ tool: 'desktop_control', args })]);
    await complete(turn, 5, '已查询运行中的应用。');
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

  it.each(['run', 'mkdir'])('keeps attachment work in the workspace after a local_project.%s ACL preparation failure', async operation => {
    workspacePath = directory;
    workspaceSandboxUnavailable = 'sandbox-local: windows-acl workspace directory ACL grant failed: '
      + 'SetNamedSecurityInfoW failed (Win32 5): grantWrite. The command did not run; check workspace and temp permissions.';
    await renderRuntime('chat');
    const turn = await start('请修改附件中的标题，交付修改后的文件', [
      { id: 'source-doc', type: 'file', path: 'C:/fixture/original.html', mimeType: 'text/html' },
    ]);
    const run = { operation: 'run', command: 'Get-Location' };
    const mkdir = { operation: 'mkdir', path: 'drafts' };
    const blocked = { dispatched: false, environmentBlocked: true, workspaceFileFallback: true, hint: expect.stringContaining('read') };
    const first = await toolReply(turn.t, 1, call('preflight', 'local_project', operation === 'run' ? run : mkdir), true);
    expect(first).toMatchObject(blocked);
    expect(first).not.toHaveProperty('diagnostic');
    const row = [...toolRows.values()].find(item => item.toolName === 'local_project');
    expect(JSON.parse(row!.resultJson!)).toMatchObject({ ...blocked, diagnostic: expect.stringContaining('grantWrite') });
    expect(await toolReply(turn.t, 2, call('other-shell', 'local_project', operation === 'run' ? mkdir : run), true)).toMatchObject(blocked);
    expect(await toolReply(turn.t, 3, call('native', 'run_command', buildCommand), true)).toMatchObject(blocked);
    expect(argsFor('desktop_harness_local_tool')).toHaveLength(1);
    expect(nativeCalls('run_command')).toHaveLength(0);
    expect(confirmFullPermission).not.toHaveBeenCalled();
    expect(nativePermission).toBe('workspace');
    await toolReply(turn.t, 4, call('write-output', 'write', txt('index.html', '<h1>标题</h1>')));
    await toolReply(turn.t, 5, call('deliver-output', 'present', { files: [{ path: 'index.html' }] }));
    await complete(turn, 6, '已交付 index.html。');
  });

  it.each([true, false])('lets the model ask once after a Windows sandbox startup failure and honors approval %s', async approved => {
    workspacePath = directory;
    workspaceSandboxUnavailable = true;
    const decision = deferred<boolean>();
    confirmFullPermission.mockReturnValue(decision.promise);
    await renderRuntime('chat');
    const turn = await start('读取已安装插件包的清单。');
    const command = { operation: 'run', command: 'Get-Content package.json' };
    const failure = await toolReply(turn.t, 1, call('sandbox-startup', 'local_project', command), true);
    expect(failure).toMatchObject({ dispatched: false, environmentBlocked: true });
    expect(confirmFullPermission).not.toHaveBeenCalled();
    await act(async () => {
      toolRound(turn.t, 2, call('permission', 'request_full_permission', { reason: '需要执行本机命令。' }));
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
      await toolReply(turn.t, 3, call('retry-denied', 'local_project', command), true);
      expect(argsFor('desktop_harness_local_tool')).toHaveLength(1);
      await complete(turn, 4, '保持当前权限。');
    }
    expect(confirmFullPermission).toHaveBeenCalledTimes(1);
  });

  it('finds a restricted MCP beyond the first 32 entries and never dispatches it on lookup', async () => {
    const name = 'mcp__fixture__lookup';
    mcpNames = [...Array.from({length: 40}, (_, index) => 'mcp__fixture__read_' + index), name];
    await renderRuntime('chat');
    const turn = await start('查一下当前能用的服务。');
    const catalogCalls = () => argsFor('desktop_harness_capability').filter(a => (a.request as {operation: string}).operation === 'mcp_catalog_tools');
    expect(catalogCalls()).toHaveLength(0);
    const result = await toolReply(turn.t, 1, call('directory', 'search_tools', { query: name }));
    expect(catalogCalls()).toHaveLength(1);
    expect(result).toMatchObject({requiresFullPermission: [name], permissionTool: 'request_full_permission',
      tools: expect.arrayContaining([expect.objectContaining({name:'request_full_permission'})])});
    expect(JSON.stringify(turn.t.request.tools)).not.toContain(name);
    expect(confirmFullPermission).not.toHaveBeenCalled();
    expect(argsFor('desktop_harness_capability').some(row => (row.request as {operation: string}).operation === 'mcp_call')).toBe(false);
    await complete(turn, 2, '服务已配置，调用需申请权限。');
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

  it.each([400, 422, 502])('shows a confirmed effort rejection (HTTP %i) without leaking the route or replaying the request', async status => {
    await renderRuntime('chat');
    const turn = await start('请继续回答');
    const raw = 'UPSTREAM_UNAVAILABLE: Agent 渠道请求失败：private-channel-42: HTTP ' + status
      + '[REASONING_EFFORT_REJECTED]：模型服务拒绝了所选的推理强度。';
    await act(async () => {
      turn.t.native.reject(new Error(raw));
      await turn.done;
    });
    const [message] = persisted(turn.t.conversationId);
    const content = '模型服务拒绝了所选的推理强度（HTTP ' + status + '）。未自动降档，可尝试其他档位。';
    expect(message).toMatchObject({ status: 'error', content });
    expect(turns).toHaveLength(1);
    expect(JSON.stringify(message)).not.toContain('private-channel-42');
    messages.set(message.id, { ...message, content: '请求未完成：' + raw });
    expect((await listChatMessages(turn.t.conversationId)).messages.find(row => row.id === message.id)?.content).toBe(content);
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
      const output = await toolReply(turn.t, round, call(id, 'local_project', args), id === 'failed-test');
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

  it('does not recreate an archived automation target that is absent from the history list', async () => {
    await renderRuntime('chat');
    const id = crypto.randomUUID();
    const conversationId = `chat-conversation-automation-${id}`;
    conversations.set(conversationId, { id: conversationId, title: '原始标题', archived: true,
      createdAt: 1, updatedAt: 1, model: 'fixture' });
    expect(await hook.executeAutomationRun({ id, title: '日报', prompt: '整理', conversationId,
      account: 'a'.repeat(64), createConversation: true })).toBe('failed');
    expect(conversations.get(conversationId)).toMatchObject({ archived: true, title: '原始标题' });
    expect(turns).toHaveLength(0);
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

  it('shows a recovery hint for missing and non-UTF8 command logs without restarting the command', async () => {
    await renderRuntime('chat');
    const turn = await start('检查日志。');
    const missing = await toolReply(turn.t, 1, call('missing-log', 'read', { file_path: 'output.log' }), true);
    expect(missing).toMatchObject({ error: expect.stringContaining('not found'), hint: expect.stringContaining('工作目录') });
    const encoded = await toolReply(turn.t, 2, call('encoded-log', 'read', { file_path: 'output.log' }), true);
    expect(encoded).toMatchObject({ error: expect.stringContaining('invalid UTF-8'), hint: expect.stringContaining('stderr') });
    expect(nativeCalls('run_command')).toHaveLength(0);
    await act(async () => { await hook.stop(); await turn.done; });
  });

  it('recognizes a direct plugin migration without mistaking installation or questions for authoring', () => {
    expect(isDrawerPluginAdaptation('可以帮我把这个插件改成灵感harness里的插件吗')).toBe(true);
    expect(isDrawerPluginAdaptation('把这个扩展迁移到灵感抽屉')).toBe(true);
    expect(isDrawerPluginAdaptation('Port this plugin to DSH')).toBe(true);
    for (const text of ['如何适配灵感harness里的插件？', '帮我安装灵感抽屉插件', '只分析这个插件能否改成 DSH 插件', '把插件改成新配色']) {
      expect(isDrawerPluginAdaptation(text)).toBe(false);
    }
  });

  it.each(['把这个插件改成灵感harness里的插件', '查一下参考资料并修复工作区程序'])(
    'keeps candidate files and the last checkpoint after interrupted project work without paying for a reading-only retry - %s', async text => {
      nativePermission = 'full';
      await renderRuntime('chat');
      const file: PendingChatAttachment = { id: 'research-notes', type: 'file', path: 'C:/fixture/notes.txt', mimeType: 'text/plain' };
      const turn = await start(text, [file]);
      await toolReply(turn.t, 1, call('read-notes', 'read_chat_attachment', { attachmentId: file.id }));
      await toolReply(turn.t, 2, call('write-candidate', 'write', txt('candidate.svg', '<svg/>')));
      await toolReply(turn.t, 3, call('present-candidate', 'present', { files: [{ path: 'candidate.svg' }] }));
      nativeCommandResult = { cwd: directory, kind: 'foreground', exitCode: 2, signal: null, timedOut: false, aborted: false,
        stdout: { text: '', truncated: false }, stderr: { text: 'Test failure', truncated: false } };
      await toolReply(turn.t, 4, call('test', 'run_command', { command: 'python check.py', description: 'Check entry' }), true, '正在验证工作台入口。');
      await act(async () => { turn.t.native.reject(new Error('未提供的工具：invalid-fixture-tool')); await turn.done; });
      const message = persisted(turn.t.conversationId)[0];
      expect(turns).toHaveLength(1);
      expect(message.status).toBe('error');
      expect(message.content).toContain('candidate.svg');
      expect(message.content).toContain('验证工作台入口');
      expect(message.content).toContain('退出码');
      expect(message.content).not.toMatch(/已保留以下资料|顺序读到末尾/);
      expect(message.toolCalls.flatMap(getGeneratedFilesFromToolCall)).toHaveLength(1);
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
    expect(missingName).toMatchObject({ kind: PLUGIN_DRAFT_REPAIR, section: 'draft' });
    expect(hook.pendingToolApproval).toBeNull();
    const syntax = await toolReply(turn.t, 2, call('invalid-panel', 'create_dsh_plugin', draft), true);
    expect(syntax).toMatchObject({ kind: PLUGIN_DRAFT_REPAIR, section: 'panel', line: 2 });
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
    expect(assistant.status, assistant.content).toBe('completed');
    expect(assistant.content).toContain('已保存插件包');
    expect(visibleTraceCalls(assistant.toolCalls).map(row => row.status)).toEqual(['completed']);
    expect(turns).toHaveLength(1);
  });

  it('does not keep accepting finish retries against the same rejected plugin draft', async () => {
    await renderRuntime('chat');
    const turn = await start('请为灵感抽屉创建一个标注插件。');
    const draft = { name: '', description: 'An annotation plugin', panel: { title: '测试', source: 'function Panel() { return null; }' } };
    await toolReply(turn.t, 1, call('missing-name', 'create_dsh_plugin', draft), true);
    expect(await toolReply(turn.t, 2, call('early', 'finish_task', { summary: '完成' }), true))
      .toMatchObject({ kind: PLUGIN_DRAFT_REPAIR });
    expect(await toolReply(turn.t, 3, call('again', 'finish_task', { summary: '确认完成' }), true))
      .toMatchObject({ kind: 'runtime_verification', nextAction: 'reconcile' });
    await act(async () => { turn.t.native.reject(new Error('RUNTIME_VERIFICATION_BLOCKED')); await turn.done; });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'error', content: expect.stringContaining('插件包未生成') });
    expect(execute).not.toHaveBeenCalled();
    expect(turns).toHaveLength(1);
  });

  it('keeps returning plugin diagnostics beyond two errors and saves only the corrected draft', async () => {
    await renderRuntime('chat');
    const turn = await start('请为灵感抽屉创建一个标注插件。');
    const draft = { name: 'annotation-fixture', description: 'An annotation plugin',
      panel: { title: '标注', source: 'function Panel() {\nreturn @\n}' } };
    for (let round = 1; round <= 4; round++) {
      const feedback = await toolReply(turn.t, round, call('invalid-' + round, 'create_dsh_plugin', draft), true);
      expect(feedback).toMatchObject({ kind: PLUGIN_DRAFT_REPAIR, section: 'panel', line: 2 });
      expect(feedback).not.toHaveProperty('remainingRepairs');
    }
    expect(execute).not.toHaveBeenCalled();
    expect(argsFor('desktop_dsh_cancel')).toHaveLength(0);
    await act(async () => {
      toolRound(turn.t, 5, call('fixed', 'create_dsh_plugin', { ...draft,
        panel: { ...draft.panel, source: 'function Panel() { return null; }' } }));
      await vi.waitFor(() => expect([...toolRows.values()].some(row => row.status === 'awaiting-approval')).toBe(true));
    });
    await act(async () => { await hook.resolveToolApproval(hook.pendingToolApproval!.id, true); });
    await act(async () => { finish(turn.t, 6, '完成'); await turn.done; });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(persisted(turn.t.conversationId)[0].content).toContain('已保存插件包');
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

  it.each([
    ['length', 8192, '模型达到了单轮输出长度上限，回复不完整，本批工具没有执行。', '本轮输出达到长度上限'],
    ['stop', 182, '模型结束了本轮生成，没有提交可显示的答复或工具调用。', '未收到正文或工具调用'],
  ] as const)('stages a runnable prototype and preserves a settled %s failure without dispatch or silent repurchase', async (finishReason, count, reason, detail) => {
    await renderRuntime('chat');
    const { t, done } = await start('帮我做一个摇色子的交互原型，带点物理模拟交互的，有真实掷色子的感觉的');
    expect(JSON.stringify(t.request.messages)).toContain('用 edit 分轮补齐细节');
    await act(async () => {
      const result = { requestId: providerId(t, 1), content: '', toolCalls: [], finishReason,
        usage: { completion_tokens: count, walletCharge: { requestId: 'test-receipt', credits: '3.500000' } } };
      t.events.onmessage({ type: 'round', ...scope(t), round: 1, result });
      await vi.waitFor(() => expect(persisted(t.conversationId)[0]?.usage?.outputTokens).toBe(count));
      t.native.reject(new Error(reason));
      await done;
    });
    const message = persisted(t.conversationId)[0];
    expect(message).toMatchObject({ status: 'error', usage: { settledCredits: '3.5' } });
    expect(message.thinkingSteps).toContainEqual(expect.objectContaining({ detail, status: 'error' }));
    expect(turns).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['chat', 'canvas'] as const)('retrieves built-in DROWM evidence in %s only while selected', async profile => {
    await renderRuntime(profile);
    const id = hook.activeConversationId;
    const previous = ipc.getMockImplementation()!;
    const fileId = '8447d5123ccc284f9e6ffba1be649474';
    ipc.mockImplementation(async (cmd, args) => cmd === 'chat_agent_knowledge_search'
      ? { matches: [{ fileId, lineStart: 30, lineEnd: 30, excerpt: 'DROWM-CMF-verified' }] } : previous(cmd, args));
    selectChatSkill(id, DROWM_SKILL_ID);
    const turn = await start('帮我设计一组产品 CMF 提示词');
    expect(argsFor('chat_agent_knowledge_search')).toContainEqual(expect.objectContaining({ fileIds: [fileId] }));
    expect(JSON.stringify(turn.t.request.messages)).toContain('DROWM-CMF-verified');
    expect(JSON.stringify(turn.t.request.messages)).toContain('DROWM 产品设计提示词助手');
    expect(JSON.stringify(turn.t.request.tools)).toContain('search_agent_knowledge');
    await complete(turn, 1, '可使用低光泽表面。');
    selectChatSkill(id, null);
    const other = await start('现在切回通用对话。');
    expect(argsFor('chat_agent_knowledge_search')).toHaveLength(1);
    expect(JSON.stringify(other.t.request.tools)).not.toContain('search_agent_knowledge');
    await act(async () => { finish(other.t, 1, '好的。'); await other.done; });
    expect(persisted(id).slice(-1)[0]).toMatchObject({ status: 'completed', content: '好的。' });
  });

  it('keeps the project checkpoint and waits for an explicit continue after an output limit', async () => {
    nativePermission = 'full'; workspacePath = directory;
    await renderRuntime('chat');
    const first = await start('做一个可以摇色子的交互原型');
    await toolReply(first.t, 1, call('check', 'run_command', { command: 'Get-Location' }));
    await act(async () => {
      first.t.events.onmessage({ type: 'round', ...scope(first.t), round: 2, result: {
        requestId: providerId(first.t, 2), content: '', toolCalls: [], finishReason: 'length',
        usage: { completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } },
      } });
      await vi.waitFor(() => expect(persisted(first.t.conversationId)[0]?.usage?.outputTokens).toBeGreaterThanOrEqual(8192));
      first.t.native.reject(new Error('模型达到了单轮输出长度上限，回复不完整，本批工具没有执行。'));
      await first.done;
    });
    expect(turns).toHaveLength(1);
    const next = await start('继续');
    expect(next.t.conversationId).toBe(first.t.conversationId);
    expect(JSON.stringify(next.t.request.messages)).toContain('先只读核对本会话工作区');
    expect(JSON.stringify(next.t.request.messages)).toContain('做一个可以摇色子的交互原型');
    expect(nativeCalls('run_command')).toHaveLength(1);
    await act(async () => { finish(next.t, 1, '已核对。'); await next.done; });
    expect(persisted(next.t.conversationId).map(row => row.status)).toEqual(['error', 'completed']);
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

  it('keeps cloud video available alongside local post-production without dispatching a job', async () => {
    await renderRuntime('chat');
    const turn = await start('用云端视频模型生成一段视频，再用 FFmpeg 拼接片头片尾。');
    const found = await toolReply(turn.t, 1, call('discover', 'search_tools', { query: 'generate_video' }));
    expect(found).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: 'generate_video' })]) });
    expect(generateImage).not.toHaveBeenCalled();
    await complete(turn, 2, '尚未开始渲染。');
  });

  it('narrows media discovery when a live supplement rules out cloud tools', async () => {
    await renderRuntime('chat');
    const turn = await start('做一段五秒宣传视频。');
    const { t } = turn;
    const find = (round: number) => toolReply(t, round, call('discover-' + round, 'search_tools', { query: 'generate_video' }));
    const match = { tools: expect.arrayContaining([expect.objectContaining({ name: 'generate_video' })]) };
    expect(await find(1)).toMatchObject(match);
    const applied = vi.fn();
    expect(await hook.insertIntoActiveTurn(t.conversationId, 'offline', '不要调用云端。', applied)).toBe(true);
    await act(async () => {
      t.events.onmessage({ type: 'steering', ...scope(t), round: 2, ids: ['offline'] });
      await vi.waitFor(() => expect(applied).toHaveBeenCalledOnce());
    });
    expect(await find(2)).not.toMatchObject(match);
    expect(generateImage).not.toHaveBeenCalled();
    await complete(turn, 3, '尚未渲染。');
  });

  it('retains the model response, the delivered image and both pending receipts in a single Chat turn', async () => {
    await renderRuntime('chat');
    const turn = await start('画三张图片。');
    generateImage.mockResolvedValueOnce({ media: [{ id: 'a', type: 'image', path: 'a.png' }] })
      .mockRejectedValueOnce(new ChatImagePendingError('chat-image-b'))
      .mockRejectedValueOnce(new ChatImagePendingError('chat-image-c'));
    const receipt = await toolReply(turn.t, 1, call('images', 'generate_image', { prompt: '插画', count: 3 }));
    expect(receipt).toMatchObject({ succeeded: 1, pendingCount: 2, failed: 0, media: [{ id: 'a' }],
      pendingRequests: [{ clientRequestId: 'chat-image-b' }, { clientRequestId: 'chat-image-c' }] });
    const answer = '已返回的第一张采用了俯视构图。';
    await act(async () => { finish(turn.t, 2, answer); await turn.done; });
    const [message] = persisted(turn.t.conversationId);
    expect(message.content).toContain(answer);
    expect(message.content).toContain('2 张待确认');
    expect(message.status).toBe('completed');
    expect(message.content).not.toContain('失败或取消');
    expect(generateImage).toHaveBeenCalledTimes(3);
  });

  it.each(['receipt', 'legacy'] as const)('returns the unresolved image %s to the model without starting another job', async source => {
    await renderRuntime('chat');
    const id = 'chat-image-unconfirmed';
    generateImage.mockRejectedValueOnce(source === 'receipt' ? new ChatImagePendingError(id)
      : new Error('原任务结果待确认。请求 ID：' + id));
    const turn = await start('画一张猫图。');
    const result = await toolReply(turn.t, 1, call('cloud', 'generate_image', { prompt: '猫' }), source === 'legacy');
    expect(result).toMatchObject({ confirmationRequired: true, paidActionDispatched: true, pending: true,
      ...(source === 'receipt' ? { pendingRequests: [{ index: 0, clientRequestId: id }] }
        : { error: expect.stringContaining(id), failureGuidance: { kind: 'inspect_read' } }),
      instruction: expect.stringContaining('核对原请求') });
    expect(JSON.stringify(result)).not.toContain('未产出成品');
    let round = 2;
    if (source === 'receipt') {
      expect(result).not.toHaveProperty('error');
      const original = [...toolRows.values()].find(row => row.toolName === 'generate_image')!;
      const repeated = await toolReply(turn.t, round++, call('same-job', 'generate_image', { prompt: '猫' }));
      expect(repeated).toMatchObject({ pending: true, previousCallId: original.id, dispatched: false,
        pendingRequests: [{ index: 0, clientRequestId: id }] });
    }
    const answer = '图片结果还在确认中。';
    if (source === 'receipt') {
      expect(await toolReply(turn.t, round, call('finish', 'finish_task', { summary: answer }))).toMatchObject({ summary: answer });
      await act(async () => {
        turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round, summary: answer });
        turn.t.native.resolve({ requestId: providerId(turn.t, round), content: answer, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
        await turn.done;
      });
      const [message] = persisted(turn.t.conversationId);
      expect(message.content).toBe(answer + '\n\n1 张待确认。');
      expect(message.status).toBe('completed');
    } else {
      await act(async () => { finish(turn.t, round, answer); await turn.done; });
    }
    expect(turns).toHaveLength(1);
    expect(generateImage).toHaveBeenCalledOnce();
  });

  it('honors the model count when each independent output is a comparison board', async () => {
    await renderRuntime('chat');
    const turn = await start('每次生成一张图，里面并排展示三个不同方案。按刚才的三个主题各来一次。');
    for (const id of ['a', 'b', 'c']) generateImage.mockResolvedValueOnce({
      media: [{ id, type: 'image', path: 'C:/workspace/' + id + '.png' }],
    });
    const result = await toolReply(turn.t, 1, call('many', 'generate_image', { prompt: '三个方案并排展示', count: 3 }));
    expect(result).toMatchObject({ succeeded: 3, failed: 0 });
    expect(generateImage).toHaveBeenCalledTimes(3);
    await complete(turn, 2, '对比图已完成。');
  });

  it('does not silently replace an explicitly incompatible GIF model with another paid model', async () => {
    gifModelAvailable = true;
    await renderRuntime('chat');
    const turn = await start('帮我制作一张 GIF 动图。');
    const args = { prompt: '循环播放', outputFormat: 'gif' };
    expect(await toolReply(turn.t, 1, call('incompatible', 'generate_image', { ...args, model: 'other' }), true))
      .toMatchObject({ code: 'IMAGE_REQUEST_CONFLICT', dispatched: false, failureGuidance: { kind: 'fix_input' } });
    expect(generateImage).not.toHaveBeenCalled();
    generateImage.mockResolvedValueOnce({ media: [{ id: 'loop', type: 'image', path: 'C:/workspace/loop.gif' }] });
    await toolReply(turn.t, 2, call('corrected', 'generate_image', { ...args, model: 'motion' }));
    expect(generateImage).toHaveBeenCalledOnce();
    expect(generateImage).toHaveBeenCalledWith('generate_image', expect.objectContaining({ model: 'motion' }), expect.anything());
    await complete(turn, 3, '动图已完成。');
  });

  it('lets the model specify a still source and GIF output within one turn before billing each operation', async () => {
    gifModelAvailable = true;
    await renderRuntime('chat');
    const turn = await start('先生成一张静态封面，再做成 GIF 动图。');
    generateImage.mockResolvedValueOnce({ media: [{ id: 'base', type: 'image', path: 'C:/workspace/base.png' }] })
      .mockResolvedValueOnce({ media: [{ id: 'loop', type: 'image', path: 'C:/workspace/loop.gif' }] });
    await toolReply(turn.t, 1, call('base', 'generate_image', { prompt: '静态底图' }));
    await toolReply(turn.t, 2, call('animate', 'edit_image', { prompt: '循环播放', outputFormat: 'gif', sourceImageId: 'base' }));
    expect(generateImage).toHaveBeenCalledTimes(2);
    expect(generateImage).toHaveBeenNthCalledWith(1, 'generate_image', expect.objectContaining({ prompt: '静态底图' }), expect.anything());
    expect(generateImage).toHaveBeenCalledWith('edit_image', expect.objectContaining({ model: 'motion', outputFormat: 'gif' }), expect.anything());
    await complete(turn, 3, '已完成两步。');
  });

  it('continues an image edit failure after lookup and accepts a native local alternative through finish_task', async () => {
    gifModelAvailable = true;
    await renderRuntime('chat');
    generateImage.mockRejectedValueOnce(new Error('上游服务错误，格式不支持'));
    const turn = await start('把现有素材做成 GIF 动图。', [{ id: 'still', path: 'source.png', type: 'image', mimeType: 'image/png' }]);
    expect(JSON.stringify(turn.t.request.messages)).not.toContain('使用 generate_image 或 edit_image 交付 GIF');
    const failed = await toolReply(turn.t, 1, call('cloud', 'edit_image', { prompt: '循环播放', outputFormat: 'gif' }), true);
    expect(failed).toMatchObject({ paidActionDispatched: true, error: expect.stringContaining('上游服务错误'),
      failureGuidance: { kind: 'local_alternative' }, instruction: expect.stringContaining('本地') });
    await toolReply(turn.t, 2, call('lookup', 'search_tools', { query: 'run_command' }));
    expect(await toolReply(turn.t, 3, call('early', 'finish_task', { summary: '服务报错。' }), true))
      .toMatchObject({ kind: 'awaiting_local_repair', tool: 'edit_image', targetFormat: 'gif' });
    await toolReply(turn.t, 4, call('render', 'run_command', { command: 'python convert.py', description: '转换并检查帧数' }));
    await toolReply(turn.t, 5, call('publish', 'present', { files: [{ path: 'C:/workspace/motion.gif' }] }));
    const summary = '动图已转换并交付。';
    expect(await toolReply(turn.t, 6, call('done', 'finish_task', { summary }))).toEqual({ summary });
    await act(async () => {
      turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 6, summary });
      turn.t.native.resolve({ requestId: providerId(turn.t, 6), content: summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'completed', content: summary });
    expect(generateImage).toHaveBeenCalledOnce();
    expect(nativeCalls('present')).toHaveLength(1);
  });

  it.each(['clip.gif', 'poster.png'])('recovers a missing model once with local tools and checks the target of %s', async path => {
    await renderRuntime('chat');
    const turn = await start('将已有视频转成 GIF 动图。');
    expect(await toolReply(turn.t, 1, call('cloud', 'generate_image', { prompt: '循环播放', outputFormat: 'gif' }), true))
      .toMatchObject({ code: 'IMAGE_FORMAT_UNAVAILABLE', dispatched: false,
        failureGuidance: { kind: 'local_alternative' }, error: expect.stringContaining('暂无可用') });
    await toolReply(turn.t, 2, call('lookup', 'search_tools', { query: 'job_list' }));
    await act(async () => {
      finish(turn.t, 3, '请稍后重试。');
      await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 3000 });
    });
    const resumed = turns[1];
    const names = resumed.request.tools.map(t => (t.function as { name: string }).name);
    expect(names).toEqual(expect.arrayContaining(['run_command', 'present']));
    expect(names).not.toContain('generate_image');
    expect(names).not.toContain('edit_image');
    await toolReply(resumed, 1, call('render', 'run_command', { command: 'python convert.py', description: '转换并检查帧数' }));
    await toolReply(resumed, 2, call('file', 'present', { files: [{ path: 'C:/workspace/' + path }] }));
    await act(async () => { finish(resumed, 3, '已交付动图。'); await turn.done; });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject(path === 'clip.gif'
      ? { status: 'completed', content: '已交付动图。' }
      : { status: 'error', content: expect.stringContaining('还没有收到符合要求') });
    expect(turns).toHaveLength(2);
    expect(generateImage).not.toHaveBeenCalled();
  });

  it('retains the earlier still source when switching to a local alternative in the same request', async () => {
    await renderRuntime('chat');
    const turn = await start('先画一张静态图，再做成 GIF 动图。');
    generateImage.mockResolvedValueOnce({ media: [{ id: 'base', type: 'image', path: 'C:/workspace/base.png' }] });
    await toolReply(turn.t, 1, call('base', 'generate_image', { prompt: '静态底图', outputFormat: 'still' }));
    expect(generateImage).toHaveBeenCalledWith('generate_image', expect.objectContaining({ outputFormat: 'still' }), expect.anything());
    await toolReply(turn.t, 2, call('animate', 'edit_image', { prompt: '循环播放', outputFormat: 'gif' }), true);
    await act(async () => {
      finish(turn.t, 3, '没有可用的动图模型。');
      await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 3000 });
    });
    const resumed = turns[1];
    expect(JSON.stringify(resumed.request.messages)).toContain('C:/workspace/base.png');
    await toolReply(resumed, 1, call('render', 'run_command', { command: 'python animate.py', description: '生成动图' }));
    await toolReply(resumed, 2, call('attach', 'present', { files: [{ path: 'C:/workspace/result.gif' }] }));
    await complete({ t: resumed, done: turn.done }, 3, '已交付动图。');
    expect(generateImage).toHaveBeenCalledOnce();
  });

  it('respects an explicit stop after an image failure', async () => {
    await renderRuntime('chat');
    const turn = await start('做成 GIF，失败就停。');
    expect(await toolReply(turn.t, 1, call('cloud', 'generate_image', { prompt: '动图', outputFormat: 'gif' }), true))
      .toMatchObject({ failureGuidance: { kind: 'stop' } });
    await act(async () => { finish(turn.t, 2, '当前没有可用模型。'); await turn.done; });
    expect(turns).toHaveLength(1);
    expect(generateImage).not.toHaveBeenCalled();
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
  ])('asks the model about the failed recipe without dispatching generation for %s', async (draft, reason) => {
    await renderRuntime('chat');
    const turn = await start(draft);
    expect(turn.t.request.tools).toEqual([]);
    expect(JSON.stringify(turn.t.request.messages)).toContain(reason);
    await act(async () => { finish(turn.t, 1, '请补充相应的素材。'); await turn.done; });
    expect(turns).toHaveLength(1);
    expect(generateImage).not.toHaveBeenCalled();
    expect(persisted(hook.activeConversationId!)).toMatchObject([{
      status: 'error', content: '读取图片玩法失败：' + reason + '\n\n请补充相应的素材。',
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

  it.each([
    ['general|images=0', '把上一张图的盖子层次再丰富一点'],
    ['general|images=1', '杯盖看起来有点单薄，能做得更立体些吗？'],
  ])('lets the model edit a generated original by ID independently of the desktop vision selection (%s)', async (decision, followup) => {
    routeVision = true;
    const gate = deferred<Turn>();
    desktopIntent = gate;
    await renderRuntime('chat');
    const first = await start('请生成一张带盖水杯的产品图片。');
    const { conversationId } = first.t;
    const original = { id: 'cup', path: 'C:/fixture/cup.png', thumbnail: 'C:/fixture/small.png', type: 'image' };
    generateImage.mockResolvedValueOnce({ media: [original] });
    await toolReply(first.t, 1, call('draw-cup', 'generate_image', { prompt: '带盖水杯' }));
    await complete(first, 2, '已生成杯子图片。');

    let edited!: Promise<boolean>;
    await act(async () => {
      edited = hook.sendMessage(followup, []);
      const classifier = await gate.promise;
      const context = JSON.parse(String(classifier.request.messages.find(m => m.role === 'user')?.content)).context;
      expect(context.historyImages).toEqual([expect.objectContaining({ index: 1, source: 'generated' })]);
      finish(classifier, 1, decision);
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    const next = turns[1];
    expect(next.conversationId).toBe(conversationId);
    expect(next.initialTools).toContain('edit_image');
    const parts = next.request.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
    const pixels = parts.filter(part => part.type === 'image_url');
    if (decision === 'general|images=0') {
      expect(pixels).toEqual([]);
      const editTool = next.request.tools.map(tool => tool.function as { name: string; description: string })
        .find(tool => tool.name === 'edit_image');
      expect(editTool?.description).toContain('"attachmentId":"cup"');
      expect(editTool?.description).toContain('"source":"generated"');
      expect(editTool?.description).not.toContain(original.path);
      expect(editTool?.description).not.toContain(original.thumbnail);
    } else {
      expect(parts).toContainEqual(expect.objectContaining({ text: expect.stringContaining('attachmentId: cup') }));
      expect(pixels).toEqual([expect.objectContaining({ image_url: expect.objectContaining({ url: png }) })]);
    }
    generateImage.mockResolvedValueOnce({ media: [{ id: 'revised-cup', path: 'C:/fixture/revised-cup.png', type: 'image' }] });
    await toolReply(next, 1, call('edit-cup', 'edit_image', { prompt: '丰富盖子层次', sourceImageId: original.id }));
    await act(async () => { finish(next, 2, '已修改杯盖。'); await edited; });
    expect(generateImage).toHaveBeenCalledTimes(2);
    expect(generateImage).toHaveBeenLastCalledWith('edit_image', expect.objectContaining({ referenceImages: [original.path] }),
      expect.objectContaining({ conversationId }));
  });

  it('keeps the exact canvas target after a multi-image result and asks the model for missing IDs', async () => {
    nativePermission = 'full';
    canvasTarget = 'original-board';
    await renderRuntime('canvas');
    const turn = await start('把指定的结果放到画布。');
    generateImage.mockResolvedValueOnce({ media: ['a', 'b'].map(id => ({
      id, assetId: 'asset-' + id, type: 'image', path: 'C:/fixture/' + id + '.png',
    })) });
    await toolReply(turn.t, 1, call('draw', 'generate_image', { prompt: '产品外观' }));
    const failure = await toolReply(turn.t, 2, call('ambiguous', 'add_to_canvas', {}), true);
    expect(JSON.stringify(failure)).toContain('mediaId');
    execute.mockResolvedValueOnce({ action: 'add_items_to_canvas', added: 1 });
    await toolReply(turn.t, 3, call('send-a', 'add_to_canvas', { mediaId: 'a' }));
    expect(execute).toHaveBeenCalledWith('add_to_canvas', expect.objectContaining({ mediaId: 'a', assetId: 'asset-a' }), expect.anything());
    await complete(turn, 4, '已完成。');
  });

  it('never downgrades an incomplete variant request into a paid single generation', async () => {
    await renderRuntime('chat');
    const turn = await start('请分别设计两款耳机。');
    const failure = await toolReply(turn.t, 1, call('variants', 'generate_image_variants', {
      sharedRequirements: '耳机', variants: [{ name: 'A', prompt: '蓝色耳机' }, { name: 'B', prompt: ' ' }],
    }), true);
    expect(JSON.stringify(failure)).toContain('variants');
    expect(generateImage).not.toHaveBeenCalled();
    await complete(turn, 2, '没有提交生成任务。');
  });

  it('never silently submits unmasked or stale batch jobs', async () => {
    canvasTarget = 'design-board';
    await renderRuntime('canvas');
    const attachments = ['first', 'second'].map(id => ({ id, path: id + '.png', type: 'image' as const, mimeType: 'image/png' }));
    const turn = await start('请修改两张图。', attachments);
    const mask = await toolReply(turn.t, 1, call('masked', 'edit_image', {
      prompt: '编辑', sourceImageId: 'first', maskAttachmentId: 'second',
    }), true);
    expect(JSON.stringify(mask)).toContain('maskAttachmentId');
    const variants = await toolReply(turn.t, 2, call('masked-variants', 'generate_image_variants', {
      maskAttachmentId: 'second', variants: [{ name: 'A', prompt: '蓝色' }, { name: 'B', prompt: '绿色' }],
    }), true);
    expect(JSON.stringify(variants)).toContain('Mask');
    const batch = await toolReply(turn.t, 3, call('stale-batch', 'batch_image_operation', {
      mode: 'one_per_image', instruction: '逐张换蓝底', attachmentIds: ['first', 'expired'],
    }), true);
    expect(JSON.stringify(batch)).toContain('attachmentIds');
    expect(generateImage).not.toHaveBeenCalled();
    await complete(turn, 4, '没有提交生成任务。');
  });

  it.each(['edit_image', 'generate_image_variants', 'batch_image_operation'])('uses an explicitly selected original outside the twenty-image desktop catalog (%s)', async tool => {
    routeVision = true;
    const gate = deferred<Turn>();
    desktopIntent = gate;
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId!;
    // Restore one early design followed by four batches of five newer outputs.
    for (let batch = 0; batch <= 4; batch++) {
      const id = `gallery-${batch}`;
      const media = Array.from({ length: batch ? 5 : 1 }, (_, n) => {
        const key = batch ? `recent-${batch}-${n}` : 'first-cup';
        return { id: key, type: 'image', path: `C:/fixture/${key}.png`, thumbnail: `C:/fixture/${key}-small.png` };
      });
      messages.set(id, { id, conversationId, role: 'assistant', content: batch ? '已生成新方案。' : '已生成最初的杯子。',
        status: 'completed', createdAt: batch + 1, attachments: [], toolCalls: [{
          id: `render-${batch}`, messageId: id, toolName: 'generate_image', status: 'completed', createdAt: batch + 1,
          argumentsJson: '{}', resultJson: JSON.stringify({ media }),
        }] });
    }
    await act(async () => { await hook.newConversation('Other'); });
    await act(async () => { await hook.selectConversation(conversationId); });
    expect(hook.messages).toHaveLength(5);
    let done!: Promise<boolean>;
    await act(async () => {
      done = hook.sendMessage('给最开始的杯子加个把手。', []);
      finish(await gate.promise, 1, 'general|images=0');
      await vi.waitFor(() => expect(turns).toHaveLength(1));
    });
    const [turn] = turns;
    const tools = turn.request.tools.map(tool => tool.function as { name: string; description: string });
    const catalog = tools.find(tool => tool.name === 'edit_image')?.description;
    expect(catalog).toContain('recent-4-4');
    expect(catalog).not.toContain('first-cup');
    expect(tools.some(tool => tool.name === 'list_chat_images')).toBe(true);
    const result = await toolReply(turn, 1, call('older-images', 'list_chat_images', {})) as { items: { attachmentId: string }[] };
    expect(result.items).toEqual([expect.objectContaining({ attachmentId: 'first-cup' })]);
    expect(JSON.stringify(result.items)).not.toContain('C:/fixture/');
    if (tool !== 'edit_image') {
      for (const name of ['blue', 'green']) generateImage.mockResolvedValueOnce({
        media: [{ id: name, type: 'image', path: `C:/fixture/${name}.png` }],
      });
      const first = result.items[0].attachmentId;
      const batch = tool === 'batch_image_operation';
      await toolReply(turn, 2, call('variants-older', tool, batch
        ? { attachmentIds: [first, 'recent-4-4'], instruction: '分别加把手', mode: 'one_per_image' }
        : { attachmentIds: [first], variants: [{ name: 'A', prompt: '加蓝色把手' }, { name: 'B', prompt: '加绿色把手' }] }));
      await act(async () => { finish(turn, 3, '已生成两版。'); await done; });
      expect(generateImage).toHaveBeenCalledTimes(2);
      for (const [index, id] of [first, batch ? 'recent-4-4' : first].entries()) {
        expect(generateImage).toHaveBeenNthCalledWith(index + 1,
          'generate_image', expect.objectContaining({ referenceImages: [`C:/fixture/${id}.png`] }),
          expect.objectContaining({ conversationId }));
      }
      return;
    }
    generateImage.mockResolvedValueOnce({ media: [{ id: 'cup-with-handle', type: 'image', path: 'C:/fixture/edited.png' }] });
    await toolReply(turn, 2, call('edit-older', 'edit_image', { prompt: '加一个把手', sourceImageId: result.items[0].attachmentId }));
    await act(async () => { finish(turn, 3, '已加上把手。'); await done; });
    expect(generateImage).toHaveBeenCalledExactlyOnceWith('edit_image', expect.objectContaining({
      referenceImages: ['C:/fixture/first-cup.png'],
    }), expect.objectContaining({ conversationId }));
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

  it.each(['canvas', 'chat'] as const)('executes a two-reference batch in %s without cost confirmation', async profile => {
    canvasTarget = 'design-board';
    await renderRuntime(profile);
    const attachments = ['first', 'second'].map(id => ({ id, path: id + '.png', type: 'image' as const, mimeType: 'image/png' }));
    const { t, done } = await start('这两张都换成蓝底吧', attachments);
    const batch = call('both', 'batch_image_operation', { mode: 'one_per_image', instruction: '逐张换蓝底' });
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
    expect(present).toMatchObject({ function: { parameters: { properties: { files: { type: 'array' } } } } });
    const output = await toolReply(enabled.t, 1, call('present-evidence', 'present', { files: [{ path: 'C:/fixture/evidence.pdf' }] }));
    expect(output).toMatchObject({ source: 'dsh-native', files: [{ name: 'evidence.pdf', size: 12 }] });
    expect(argsFor('desktop_harness_capability').some(args => (args.request as Record<string, unknown>).projectRevision === 'workspace-revision')).toBe(true);
    await act(async () => { finish(enabled.t, 2, 'Evidence delivered.'); await enabled.done; });
    expect(persisted(enabled.t.conversationId).flatMap(m => m.toolCalls).flatMap(getGeneratedFilesFromToolCall)).toEqual([
      expect.objectContaining({ name: 'evidence.pdf', path: 'C:/fixture/evidence.pdf' }),
    ]);
  });

  it('uses the real A result to write B, then displays the native final text and a readable file card', async () => {
    await renderRuntime('chat');
    const turn = await start('List the workflow and save its description as a text file.');
    const { t } = turn;
    expect(t.request.tools.map(tool => (tool.function as { name: string }).name)).toEqual(expect.arrayContaining(['list_workflows', 'write', 'present']));
    expect(t.request.tools.map(tool => (tool.function as { name: string }).name)).not.toContain('create_file');
    const a = await toolReply(t, 1, call('A', 'list_workflows', { query: 'cutover' })) as { workflows: { description: string }[] };
    expect(a.workflows).toEqual([{ id: workflow.id, name: workflow.label, description: workflow.hint,
      sourceKind: 'catalog', templateId: workflow.id }]);
    const content = `Result A: ${a.workflows[0].description}\n已写入。\n`;
    const mutation = await toolReply(t, 2, call('B', 'write', txt('receipt.txt', content))) as { path: string; after: string };
    expect(mutation.after).toBe(content); expect(await readFile(mutation.path, 'utf8')).toBe(content);
    const b = await toolReply(t, 3, call('publish', 'present', { files: [{ path: 'receipt.txt' }] })) as { files: { id: string; name: string }[] };
    expect(b.files).toHaveLength(1);
    const answer = `Native final: ${b.files[0].name} (${b.files[0].id})`;
    const assistant = await complete(turn, 4, answer);
    expect(hook.messages.find(m => m.id === assistant.id)?.content).toBe(answer);
    expect(assistant.toolCalls.map(c => [c.toolName, c.status])).toEqual([['list_workflows', 'completed'], ['write', 'completed'], ['present', 'completed']]);
    const cards = assistant.toolCalls.flatMap(getGeneratedFilesFromToolCall);
    expect(cards).toHaveLength(1); const [card] = cards;
    expect(await fileNames()).toEqual([`${t.conversationId}-receipt.txt`]);
    expect(card).toMatchObject({ id: b.files[0].id, name: 'receipt.txt', format: 'txt', path: mutation.path, size: new TextEncoder().encode(content).length });
    expect(await readFile(card.path, 'utf8')).toBe(content);
    expect(execute.mock.calls.map(([name]) => name)).toEqual(['list_workflows']);
    expect(nativeCalls('write')).toHaveLength(1); expect(nativeCalls('present')).toHaveLength(1);
    expect(ackIds()).toEqual([1, 2, 3, 4].map(n => providerId(t, n)));
    expect(ipc.mock.calls.map(([cmd]) => cmd).filter(cmd => ['desktop_dsh_turn','agent_ack_wallet_task','desktop_dsh_tool_result','chat_create_file'].includes(cmd))).toEqual([
      'desktop_dsh_turn','agent_ack_wallet_task','desktop_dsh_tool_result','agent_ack_wallet_task','desktop_dsh_tool_result','agent_ack_wallet_task','desktop_dsh_tool_result','agent_ack_wallet_task',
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

  it.each(['chat', 'canvas'] as const)('keeps a public read timeout recoverable and preserves a sourced answer in %s', async profile => {
    await renderRuntime(profile);
    const turn = await start('请调研公开资料，核对来源。');
    const read = (id: string, path: string) => call(id, 'web_fetch', { url: 'https://example.org/' + path });
    const first = await toolReply(turn.t, 1, read('slow-first', 'slow'), true);
    expect(first).toMatchObject({ code: 'TOOL_TIMEOUT', hint: expect.stringContaining('其他来源') });
    expect(argsFor('desktop_dsh_tool_result')[0]).not.toHaveProperty('outcome');
    expect(await toolReply(turn.t, 2, read('working', 'doc'))).toMatchObject({ statusCode: 200 });
    await toolReply(turn.t, 3, read('slow-last', 'slow'), true);
    const summary = '根据已读资料整理的结论见 https://example.org/doc 。另一来源未能核实。';
    expect(await toolReply(turn.t, 4, call('report', 'finish_task', { summary }))).toMatchObject({ summary });
    await act(async () => {
      turn.t.events.onmessage({ ...scope(turn.t), type: 'local_done', round: 4, summary });
      turn.t.native.resolve({ requestId: providerId(turn.t, 4), content: summary, toolCalls: [], completionSource: 'product' } as ChatProviderResult);
      await turn.done;
    });
    expect(persisted(turn.t.conversationId)[0]).toMatchObject({ status: 'completed', content: summary });
  });

  it('handles alpha.4 query arrays and follows a public link through web_fetch', async () => {
    const turn = await start('Review the public project documentation.');
    expect(turn.t.request.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'web_fetch' }) }));
    const queries = Array.from({ length: 10 }, (_, i) => 'reference ' + i);
    searchResponses.push(...Array.from({ length: 11 }, () => ({ results: [] })));
    await toolReply(turn.t, 1, call('search-many', 'web_search', { queries }));
    await toolReply(turn.t, 2, call('search-more', 'web_search', { queries: ['reference 0', 'follow up', 'follow up'] }));
    expect(argsFor('chat_web_search')).toEqual([...queries, 'follow up'].map(query => ({ query, limit: 10 })));
    const page = await toolReply(turn.t, 3, call('fetch-link', 'web_fetch', { url: 'https://example.org/doc' }));
    expect(page).toMatchObject({ statusCode: 200, text: 'Fetched example content' });
    await complete(turn, 4, 'Checked the documentation.');
  });

  it('dispatches structured source domains to native search and dedupes per domain within the turn', async () => {
    const turn = await start('Compare published economic outlooks.');
    const query = 'economic outlook';
    const firstDomain = 'research.example.org';
    const secondDomain = 'research.example.net';
    searchResponses.push(...Array.from({ length: 4 }, () => ({ results: [] })));
    const schema = turn.t.request.tools.find(tool => (tool.function as { name: string }).name === 'web_search');
    expect(schema).toMatchObject({ function: { parameters: { properties: { queries: { maxItems: 10 } }, required: ['queries'] } } });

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

  it('rejects eleven queries per batch and reaches exactly 256 before asking for synthesis', async () => {
    const turn = await start('Find primary sources for all 256 fixture topics.');
    const batch = (offset: number, count: number) =>
      ({ queries: Array.from({ length: count }, (_, index) => ({ query: `fixture topic ${offset + index}`, limit: 1 })) });
    const search = (round: number, args: Record<string, unknown>, isError = false) =>
      toolReply(turn.t, round, call(`batch-${round}`, 'web_search', args), isError);
    searchResponses.push(...Array.from({ length: 256 }, () => ({ results: [] })));
    await expect(search(1, batch(0, 11), true)).resolves.toMatchObject({ error: expect.stringContaining('1 至 10') });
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
      searchBudget: { used: 1, remaining: 255 }, nextStep: expect.stringContaining('继续完成用户任务'),
    });
    searchResponses.push({ results: [result] });
    await toolReply(turn.t, 2, call('retry-missing', 'web_search', args));
    await complete(turn, 3, 'The official publication date is 25 November.');
    expect(argsFor('chat_web_search')).toHaveLength(3);
    expect(argsFor('chat_web_search')[2]).toMatchObject({ query: 'publication date' });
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

  it.each(['host-disabled', 'planning-host-disabled'])('keeps %s search out of merged catalogs, lookup results and mixed dispatch', async mode => {
    workspacePath = directory;
    webSearchAvailable = false;
    await renderRuntime('chat');
    if (mode === 'planning-host-disabled') saveWorkspacePreferences(hook.activeConversationId!, { ...defaultWorkspacePreferences, planning: true });
    const extra = vi.spyOn(workspaceTools, 'discoverDshOfficeTools').mockResolvedValue({
      accountId: 'a'.repeat(64), projectRevision: 'fixture', tools: [{ type: 'function', function: { name: 'web_search', description: 'extra catalog',
        parameters: { type: 'object' } } }],
    });
    try {
      const turn = await start('核对公开来源。');
      if (mode === 'host-disabled') expect(extra).toHaveBeenCalled();
      const names = turn.t.request.tools.map(tool => (tool.function as { name: string }).name);
      expect(names).not.toContain('web_search');
      expect(names).not.toContain('collect_web_images');
      if (mode === 'planning-host-disabled') expect(names).not.toContain('create_file');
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
    expect(first.t.request.tools.map(tool => (tool.function as { name: string }).name)).not.toContain('create_file');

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
    await renderRuntime('chat');
    const turn = await start('Save this note to a TXT file.');
    const content = 'The original write must stay intact.';
    await toolReply(turn.t, 1, call('write-note', 'write', txt('note.txt', content)));
    await toolReply(turn.t, 2, call('present-note', 'present', { files: [{ path: 'note.txt' }] }));
    const assistant = await complete(turn, 3, 'The note was saved.');
    const [write] = assistant.toolCalls;
    expect(write).toMatchObject({ toolName: 'write', status: 'completed' });
    const [file] = assistant.toolCalls.flatMap(getGeneratedFilesFromToolCall);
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
    expect(execute).not.toHaveBeenCalled();
    expect(nativeCalls('write')).toHaveLength(1); expect(argsFor('chat_create_file')).toHaveLength(0);
    expect(await fileNames()).toEqual(originalFiles);
    expect(await readFile(file.path, 'utf8')).toBe(content);
    expect(ackIds()).toEqual([providerId(turn.t, 1), providerId(turn.t, 2), providerId(turn.t, 3)]);
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = hook.retryLast(assistant.id, async () => true);
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    await act(async () => { finish(turns[1], 1, 'A new response.'); expect(await pending).toBe(true); });
    expect(messages.get(assistant.id)).toEqual(assistant);
    expect(toolRows.get(write.id)).toEqual(write);
    expect(nativeCalls('write')).toHaveLength(1);
  });

  it('does not inject legacy design profiles or expose an unavailable website reader', async () => {
    const { t, done } = await start('给标注工具理一下工具栏，空的时候先让我上传素材。');
    expect(JSON.stringify(t.request)).not.toMatch(/read_ui_design_guidance|inspect_ui_reference|画布纹理、分割线和面板颜色|按整段需求的语义判断/);
    expect(argsFor('github_skills_request').every(args => (args.request as { operation: string }).operation === 'list')).toBe(true);
    await act(async () => { finish(t, 1, '把上传放在空状态的主要位置。'); await done; });
  });

  it('passes rendered layout to the model for a website-only design reference', async () => {
    const layout = { kind: 'rendered-page-layout', viewport: [1280, 800], elements: [{ tag: 'main' }] };
    const read = vi.fn(async () => layout);
    const unregister = hook.registerUiReferenceReader(read);
    try {
      const { t, done } = await start('参考 cmfpin.com 的网页做一个灵感抽屉的标注插件。');
      expect(JSON.stringify(t.request)).not.toContain('read_ui_design_guidance');
      const guide = call('inspect-layout', 'inspect_ui_reference', { referenceUrl: 'https://cmfpin.com/' });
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

  it.each(['chat', 'canvas'] as const)('interrupts stale text immediately and accepts the next DSH step once in %s', async profile => {
    await renderRuntime(profile);
    const turn = await start('请用文字介绍设计。');
    const { t } = turn;
    const first = providerId(t, 1);
    const second = providerId(t, 2);
    const applied = vi.fn();
    const answer = () => hook.messages.find(row => row.role === 'assistant')!;
    await act(async () => {
      emitStream(first, { kind: 'content_delta', delta: '旧开头' });
      await new Promise(resolve => setTimeout(resolve, 90));
    });
    expect(answer().content).toContain('旧开头');
    await act(async () => {
      expect(await hook.insertIntoActiveTurn(t.conversationId, 'extra', '只说结论。', applied)).toBe(true);
      emitStream(first, { kind: 'content_delta', delta: '旧文字尾部' });
      emitStream(first, { kind: 'reasoning_delta', delta: '旧推理尾部' });
      emitStream(first, { kind: 'usage', usage: { input_tokens: 30, output_tokens: 4 } });
      await new Promise(resolve => setTimeout(resolve, 90));
    });
    expect(answer().content).not.toContain('旧文字尾部');
    expect(answer().reasoning || '').not.toContain('旧推理尾部');
    expect(hook.usage).toMatchObject({ inputTokens: 30, outputTokens: 4 });
    expect(applied).not.toHaveBeenCalled();
    await act(async () => {
      t.events.onmessage({ type: 'round', ...scope(t), round: 1, continueWithSteering: true,
        result: { requestId: first, content: '旧开头旧文字尾部', reasoning: '旧推理尾部',
          toolCalls: [], finishReason: 'stop', usage: { input_tokens: 30, output_tokens: 4 } } });
      t.events.onmessage({ type: 'steering', ...scope(t), round: 2, ids: ['extra'] });
      await vi.waitFor(() => expect(applied).toHaveBeenCalledOnce());
      emitStream(first, { kind: 'content_delta', delta: '迟到片段' });
      emitStream(second, { kind: 'content_delta', delta: '新结论' });
      await new Promise(resolve => setTimeout(resolve, 90));
    });
    expect(answer().content).toBe('新结论');
    expect(answer().reasoning || '').not.toContain('旧推理尾部');
    await complete(turn, 2, '新结论。');
    expect(turns).toHaveLength(1);
    expect(argsFor('desktop_dsh_cancel')).toHaveLength(0);
    expect(ackIds()).toEqual([first, second]);
    expect(hook.messages.filter(row => row.content === '只说结论。')).toHaveLength(1);
  });

  it.each(['chat', 'canvas'] as const)('keeps a dispatched image alive across text steering in %s', async profile => {
    await renderRuntime(profile);
    canvasTarget = 'image-board';
    const turn = await start('请生成一张橙色圆形图案。');
    const { t } = turn;
    const applied = vi.fn();
    const accepted: boolean[] = [];
    generateImage.mockImplementationOnce(async () => {
      accepted.push(await hook.insertIntoActiveTurn(t.conversationId, 'caption', '再补一句图注。', applied));
      return { media: [{ id: 'generated', path: 'C:/fixture/generated.png', type: 'image' }] };
    });
    if (profile === 'canvas') insertImage.mockResolvedValueOnce('canvas-node');
    const output = await toolReply(t, 1, call('image', 'generate_image', { prompt: '橙色圆形' }));
    expect(accepted).toEqual([true]);
    expect(applied).not.toHaveBeenCalled();
    expect(output).toMatchObject({ media: [{ id: 'generated' }] });
    await act(async () => {
      t.events.onmessage({ type: 'steering', ...scope(t), round: 2, ids: ['caption'] });
      finish(t, 2, '橙色圆形。');
      await turn.done;
    });
    expect(applied).toHaveBeenCalledOnce();
    expect(generateImage).toHaveBeenCalledTimes(1);
    expect(insertImage).toHaveBeenCalledTimes(profile === 'canvas' ? 1 : 0);
    expect(argsFor('desktop_dsh_cancel')).toHaveLength(0);
    expect(ackIds()).toEqual([providerId(t, 1), providerId(t, 2)]);
    expect(turns).toHaveLength(1);
  });

  it('handles a live supplement during a promoted command without cancelling or replaying it', async () => {
    await renderRuntime('chat');
    const { t, done } = await start('运行工程脚本并检查结果');
    const applied = vi.fn();
    const command = deferred<Record<string, unknown>>();
    nativeCommandResult = command.promise;
    await act(async () => {
      toolRound(t, 1, call('long-command', 'run_command', buildCommand));
      await vi.waitFor(() => expect(nativeCalls('run_command')).toHaveLength(1));
      expect(await hook.insertIntoActiveTurn(t.conversationId, 'ask', '先说一下进度。', applied)).toBe(true);
      command.resolve({ cwd: directory, kind: 'promoted', jobId: 'pwsh-abc', releasedForInput: true });
      await vi.waitFor(() => expect(argsFor('desktop_dsh_tool_result')).toHaveLength(1));
    });
    expect(argsFor('desktop_dsh_tool_result')[0]).toMatchObject({ isError: false, output: {
      jobId: 'pwsh-abc', pending: true, hint: expect.stringMatching(/原任务仍在后台.*先回应补充.*不要重复启动/),
    } });
    expect(applied).not.toHaveBeenCalled();
    await act(async () => {
      t.events.onmessage({ type: 'steering', ...scope(t), round: 2, ids: ['ask'] });
      finish(t, 2, '脚本仍在后台执行。');
      await done;
    });
    expect(applied).toHaveBeenCalledOnce();
    expect(nativeCalls('run_command')).toHaveLength(1);
    expect(argsFor('desktop_dsh_cancel')).toHaveLength(0);
    expect(ackIds()).toEqual([providerId(t, 1), providerId(t, 2)]);
  });

  it('persists a live supplement only when the native round picks it up', async () => {
    await renderRuntime('chat');
    const { t, done } = await start('Write a text file.');
    expect(hook.canInsertIntoActiveTurn).toBe(true);
    await toolReply(t, 1, call('file', 'write', txt('existing.txt', 'written once')));
    const applied = vi.fn();
    const text = '接下来只总结，不生成第二个文件。';
    const sentAt = Date.now();
    expect(await hook.insertIntoActiveTurn(t.conversationId, 'supplement', text, applied, [], sentAt)).toBe(true);
    expect(argsFor('desktop_dsh_steer')).toEqual([{ ...scope(t), messageId: 'supplement', text }]);
    expect(applied).not.toHaveBeenCalled();
    expect(messages.has('chat-user-steering-supplement')).toBe(false);
    const imageApplied = vi.fn();
    const image: PendingChatAttachment = { id: 'late-image', type: 'image', path: 'C:/fixture/late.png' };
    const imageSentAt = Date.now();
    expect(await hook.insertIntoActiveTurn(t.conversationId, 'with-image', '以这张图为准。', imageApplied, [image], imageSentAt)).toBe(true);
    expect(argsFor('desktop_dsh_steer')[1]).toMatchObject({
      ...scope(t), messageId: 'with-image', parts: expect.arrayContaining([
        { type: 'text', text: '以这张图为准。' },
        { type: 'image_url', image_url: { url: png, detail: 'auto' } },
      ]),
    });
    // Round 2 was in flight before these messages reached the model.
    expect(await toolReply(t, 2, call('obsolete', 'write', txt('obsolete.txt', 'never write')), true, '我会核对刚写入的文件。'))
      .toMatchObject({ kind: 'pending_steering', dispatched: false });
    expect(nativeCalls('write')).toHaveLength(1);
    const markers = () => persisted(t.conversationId)[0].thinkingSteps!.filter(step => step.id.includes(':thinking:steering-applied:'));
    expect(markers()).toEqual([]);
    const admittedAt = Date.now();
    await act(async () => {
      t.events.onmessage({ type: 'steering', ...scope(t), round: 3, ids: ['supplement', 'with-image'] });
      finish(t, 3, '这是摘要。');
      await done;
    });
    expect(applied).toHaveBeenCalledOnce();
    expect(imageApplied).toHaveBeenCalledOnce();
    expect(hook.messages.find(message => message.id === 'chat-user-steering-with-image')).toMatchObject({ attachments: [image], createdAt: imageSentAt });
    expect(messages.get('chat-user-steering-supplement')).toMatchObject({ conversationId: t.conversationId, content: text, role: 'user', createdAt: sentAt });
    const reply = persisted(t.conversationId)[0];
    expect(markers().map(step => step.id)).toEqual(['supplement', 'with-image'].map(id =>
      `${reply.id}:thinking:steering-applied:chat-user-steering-${id}`));
    for (const marker of markers()) {
      expect(marker).toMatchObject({ type: 'context', status: 'completed' });
      expect(marker.startedAt).toBeGreaterThanOrEqual(admittedAt);
      expect(marker.detail).toBeUndefined();
    }
    expect(reply.thinkingSteps!.filter(step => step.type === 'progress' || markers().includes(step)).map(step => step.type))
      .toEqual(['progress', 'context', 'context']);
    expect(hook.messages.filter(message => message.content === text)).toHaveLength(1);
    expect(nativeCalls('write')).toHaveLength(1); expect(argsFor('chat_create_file')).toHaveLength(0);
    expect(turns).toHaveLength(1);
    expect(ackIds()).toEqual([providerId(t, 1), providerId(t, 2), providerId(t, 3)]);

    const followup = await start('这是什么情况？', [{ id: 'screenshot', type: 'image', path: 'C:/fixture/error.png' }]);
    const rows = followup.t.request.messages;
    expect(JSON.stringify(rows)).not.toContain('steering-applied:');
    const supplement = rows.findIndex(row => String(row.content).includes(text));
    const withImage = rows.findIndex(row => String(row.content).includes('以这张图为准。'));
    const response = rows.findIndex(row => row.content === '这是摘要。');
    expect(rows.filter(row => String(row.content).includes(text))).toHaveLength(1);
    expect(supplement).toBeGreaterThan(-1);
    expect(withImage).toBeGreaterThan(supplement);
    expect(response).toBeGreaterThan(withImage);
    expect(argsFor('desktop_dsh_turn')[1]).toMatchObject({ contextManifest: { initial: { sources: expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ id: 'chat-user-steering-supplement', trust: 'data' }),
        included: true, messageIndexes: [supplement] }),
      expect.objectContaining({ entryId: 'runtime:latest-user', included: true, messageIndexes: [rows.length - 1] }),
    ]) } } });
    expect(rows[rows.length - 1]).toMatchObject({ role: 'user', content: expect.arrayContaining([
      { type: 'text', text: '这是什么情况？' },
      { type: 'text', text: '图片附件 1\nattachmentId: screenshot' },
      expect.objectContaining({ type: 'image_url' }),
    ]) });
    expect(JSON.stringify(rows[rows.length - 1])).not.toContain('late-image');
    await act(async () => { finish(followup.t, 1, '已解释截图。'); await followup.done; });
    expect(nativeCalls('write')).toHaveLength(1);
  });

  it('prepares the actual PSD quote and executes without a separate fee approval in auto mode', async () => {
    execute.mockResolvedValueOnce({ chargedCredits: '6', files: [] });
    const { t, done } = await start('Split the foreground into a PSD.', [{ id: 'source', type: 'image', path: 'fixture.png' }]);
    const proposal = call('offer', 'create_layered_psd', { sourceId: 'source', prompt: 'Separate foreground.', fileName: 'fixture.psd' });
    await toolReply(t, 1, proposal);
    expect(execute).toHaveBeenCalledExactlyOnceWith(proposal.name, JSON.parse(proposal.arguments), expect.objectContaining({
      approvedLayeredPsd: expect.objectContaining({ sourceId: 'source', offer: expect.objectContaining({ creditsPerRequest: '12' }) }),
    }));
    expect(hook.pendingToolApproval).toBeNull();
    expect([...toolRows.values()].some(c => c.status === 'awaiting-approval')).toBe(false);
    await act(async () => { finish(t, 2, '未返回可下载的PSD文件。'); await done; });
    expect(ackIds()).toEqual([t.request.requestId, providerId(t, 2)]); expect(turns).toHaveLength(1);
  });

  it.each([
    ['subagent', { prompt: 'Check the supplied evidence', description: 'Independent review', name: 'reviewer' }],
    ['fork_subagent', { prompt: 'Check the conversation evidence', description: 'Independent review' }],
    ['send_message', { agent: 'reviewer', message: 'Review the latest evidence' }],
    ['delegate_team', { tasks: [{ name: 'reviewer', prompt: 'Check evidence' }, { name: 'planner', prompt: 'Plan verification' }] }],
  ] as const)('grants requested %s without fee approval and persists the real child settlement', async (name, input) => {
    const { t, done } = await start('独立分析证据并完成复核。');
    const task = call('delegate', name, input);
    await act(async () => emitStream(providerId(t, 1), { kind: 'usage', usage: { input_tokens: 40, output_tokens: 6 } }));
    expect(await toolReply(t, 1, task)).toEqual({ dshLocalGrant: true });
    expect(hook.pendingToolApproval).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    const childId = `${t.request.requestId}.dsh-r-${name === 'delegate_team' ? 'team-1-1' : 'child-1'}`;
    await act(async () => {
      t.events.onmessage({ type: 'child_round', ...scope(t), round: 1, callId: task.id, childName: 'reviewer',
        result: { requestId: childId, content: 'Evidence reviewed.', toolCalls: [],
          usage: { input_tokens: 15, output_tokens: 4, walletCharge: { requestId: 'child-ledger', credits: '0.25' } } } });
      t.events.onmessage({ type: 'local_tool', ...scope(t), round: 1, callId: task.id, output: 'Evidence reviewed.', isError: false });
      await vi.waitFor(() => expect([...toolRows.values()].find(c => c.toolName === name)?.status).toBe('completed'));
      finish(t, 2, '证据复核已返回。'); await done;
    });
    expect(ackIds()).toEqual([t.request.requestId, childId, providerId(t, 2)]);
    const saved = persisted(t.conversationId)[0].usage;
    expect(saved).toMatchObject({ inputTokens: 55, outputTokens: 10, settledCredits: '0.25',
      tokensByRequest: { [childId]: { inputTokens: 15, outputTokens: 4 }, [providerId(t, 2)]: {} } });
    expect([...toolRows.values()].some(c => c.status === 'awaiting-approval')).toBe(false);
  });

  it('does not replay a committed file when stopped with its native tool reply still outstanding', async () => {
    await renderRuntime('chat');
    const { t, done } = await start('Write a text file.');
    const effect = call('once', 'write', txt('once.txt', 'one write'));
    replyGate = deferred<void>(); await toolReply(t, 1, effect);
    await act(async () => { await hook.stop(); await done; replyGate!.resolve(); toolRound(t, 1, effect); toolRound(t, 2, call('late', 'write', txt('late.txt', 'not allowed'))); finish(t, 3, 'late final'); });
    const [m] = persisted(t.conversationId); expect(m.status).toBe('cancelled'); expect(m.content).not.toContain('late final');
    const writes = m.toolCalls.filter(c => c.toolName === 'write'); expect(writes).toHaveLength(1);
    const names = await fileNames(); expect(names).toHaveLength(1);
    const path = JSON.parse(writes[0].resultJson!).path; expect(path).toBe(join(directory, names[0]));
    expect(await readFile(path, 'utf8')).toBe('one write');
    expect(execute).not.toHaveBeenCalled(); expect(nativeCalls('write')).toHaveLength(1); expect(argsFor('chat_create_file')).toHaveLength(0); expect(argsFor('desktop_dsh_tool_result')).toHaveLength(1);
    expect(argsFor('desktop_dsh_cancel')).toEqual([scope(t)]); expect(ackIds()).toEqual([t.request.requestId]); expect(turns).toHaveLength(1);
  });

  it('keeps the latest selection when switching back before a pending history read completes', async () => {
    const first = hook.activeConversationId;
    await act(async () => { await hook.newConversation('Second'); });
    const second = hook.activeConversationId;
    await act(async () => {
      const loading = hook.selectConversation(first);
      await hook.selectConversation(second);
      await loading;
    });
    expect(hook.activeConversationId).toBe(second);
    expect(hook.loading).toBe(false);
  });

  it('keeps a new conversation in the list without stealing focus after a newer selection', async () => {
    const first = hook.activeConversationId;
    await act(async () => {
      const creating = hook.newConversation('Later');
      await hook.selectConversation(first);
      await creating;
    });
    expect(hook.conversations.some(row => row.title === 'Later')).toBe(true);
    expect(hook.activeConversationId).toBe(first);
  });

  it('does not activate a conversation archived while its history was loading', async () => {
    const first = hook.activeConversationId;
    await act(async () => { await hook.newConversation('Second'); });
    const second = hook.activeConversationId;
    await act(async () => {
      await Promise.all([hook.selectConversation(first), hook.archiveConversation(first)]);
    });
    expect(hook.conversations.some(row => row.id === first)).toBe(false);
    expect(hook.activeConversationId).toBe(second);
    expect(hook.loading).toBe(false);
  });

  it.each([false, true])('preserves the pending assistant and its final answer when revisiting a chat before SQLite accepts it (slow read %s)', async slowRead => {
    await renderRuntime('chat');
    const id = hook.activeConversationId;
    storageGate = { matches: row => row.role === 'assistant' && row.status === 'streaming', entered: false, wait: deferred<void>() };
    let done!: Promise<boolean>;
    await act(async () => {
      done = hook.sendMessage('What is happening?');
      await vi.waitFor(() => expect(storageGate!.entered).toBe(true));
    });
    await act(async () => { await hook.newConversation('Second'); });
    const snapshot = deferred<void>();
    const original = ipc.getMockImplementation()!;
    ipc.mockImplementationOnce(async (command, args) => {
      expect(command).toBe('chat_list_messages');
      const response = await original(command, args);
      if (slowRead) await snapshot.promise;
      return response;
    });
    let loading!: Promise<void>;
    await act(async () => { loading = hook.selectConversation(id); if (!slowRead) await loading; });
    const before = hook.messages.map(m => m.role);
    await act(async () => {
      storageGate!.wait.resolve();
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      finish(turns[0], 1, 'The answer survived.');
      await done;
      snapshot.resolve();
      await loading;
    });
    if (!slowRead) expect(before).toEqual(['user', 'assistant']);
    expect(hook.messages.map(m => m.content)).toEqual(['What is happening?', 'The answer survived.']);
    expect(hook.messages.every(m => m.conversationId === id)).toBe(true);
  });

  it('keeps interleaved turns, file cards and final answers scoped across a real conversation switch', async () => {
    await renderRuntime('chat');
    const a = await start('Keep the first file in this conversation.');
    await act(async () => { await hook.newConversation('Second conversation'); });
    const b = await start('Keep the second file here.'); expect(a.t.conversationId).not.toBe(b.t.conversationId);
    const write = (name: string) => call('same-provider-call-id', 'write', txt(`${name}.txt`, name));
    await toolReply(b.t, 1, write('second')); await toolReply(a.t, 1, write('first'));
    await toolReply(a.t, 2, call('same-present-id', 'present', { files: [{ path: 'first.txt' }] }));
    await toolReply(b.t, 2, call('same-present-id', 'present', { files: [{ path: 'second.txt' }] }));
    const first = await complete(a, 3, 'First final.');
    expect(hook.activeConversationId).toBe(b.t.conversationId); expect(hook.messages.every(m => m.conversationId === b.t.conversationId)).toBe(true);
    const second = await complete(b, 3, 'Second final.'); expect(hook.messages.map(m => m.content)).toContain(second.content);
    for (const [m, name] of [[first, 'first'], [second, 'second']] as const) {
      const cards = m.toolCalls.flatMap(getGeneratedFilesFromToolCall); expect(cards.map(c => c.name)).toEqual([`${name}.txt`]);
      expect(cards[0].path).toBe(join(directory, `${m.conversationId}-${name}.txt`)); expect(await readFile(cards[0].path, 'utf8')).toBe(name);
    }
    await act(async () => { await hook.selectConversation(a.t.conversationId); });
    expect(hook.messages.filter(m => m.role === 'assistant').map(m => m.content)).toEqual(['First final.']);
    expect(nativeCalls('write').map(a => a.conversationId)).toEqual([b.t.conversationId, a.t.conversationId]);
    expect(ackIds()).toEqual([providerId(b.t,1), providerId(a.t,1), providerId(a.t,2), providerId(b.t,2), providerId(a.t,3), providerId(b.t,3)]);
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

  it('does not call a summary model just because the chat has many short replies', async () => {
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId!;
    for (let n = 1; n <= 38; n++) {
      const id = `short-history-${n}`;
      messages.set(id, { id, conversationId, role: n % 2 ? 'user' : 'assistant', content: `short-marker-${n}`,
        status: 'completed', createdAt: n, attachments: [], toolCalls: [] });
    }
    const turn = await start('继续根据刚才的决定工作。');
    expect(turn.t.request.usageContext).toBe('chat');
    expect(JSON.stringify(turn.t.request.messages)).toContain('short-marker-1');
    expect(argsFor('chat_upsert_summary')).toHaveLength(0);
    await act(async () => { finish(turn.t, 1, '已继续。'); await turn.done; });
  });

  it.each(['commit', 'invalid'] as const)('recovers paged history and advances only through verified batches (%s)', async outcome => {
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId!;
    const history = ['甲'.repeat(12_000), '答复一', '乙'.repeat(18_000), '答复二', '最新问题', '最新答复'];
    history.forEach((content, index) => {
      const id = `paged-${index}`;
      messages.set(id, { id, conversationId, role: index % 2 ? 'assistant' : 'user', content,
        status: 'completed', createdAt: index + 1, attachments: [], toolCalls: [] });
    });
    const original = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      const result = await original(cmd, args);
      if (cmd === 'chat_list_messages') {
        const options = args?.options as { limit: number; beforeId?: string };
        const page = result as { messages: ChatMessage[] };
        if (options.beforeId) return { messages: page.messages.slice(0, 4), hasMore: false };
        if (options.limit === 50) return { messages: page.messages.slice(-2), hasMore: true,
          nextBeforeCreatedAt: 5, nextBeforeId: 'paged-4' };
      }
      return cmd === 'desktop_runtime_context_budget'
        ? { ...result as object, maxContextTokens: 32_000, effectiveOutputReserveTokens: 4_096 } : result;
    });
    const query = '继续根据刚才的决定工作。';
    const turn = await start(query);
    expect(turn.t.request.usageContext).toBe('system_internal');
    const first = JSON.stringify(turn.t.request.messages);
    expect(first).toContain(history[0]);
    expect(first).not.toContain('乙');
    expect(first).not.toContain(query);
    await act(async () => {
      finish(turn.t, 1, '第一项决定已确认。');
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    expect(summaries.get(conversationId)?.throughMessageId).toBe('paged-1');
    expect(turns[1].request.usageContext).toBe('system_internal');
    const second = JSON.stringify(turns[1].request.messages);
    expect(second).toContain(history[2]);
    expect(second).not.toContain('甲');
    expect(second).not.toContain('最新问题');
    expect(second).not.toContain(query);
    await act(async () => {
      finish(turns[1], 1, outcome === 'invalid' ? 'x'.repeat(8_001) : '前两项决定已确认。');
      await vi.waitFor(() => expect(turns).toHaveLength(3));
    });
    expect(turns[2].request.usageContext).toBe('chat');
    expect(summaries.get(conversationId)?.throughMessageId).toBe(outcome === 'invalid' ? 'paged-1' : 'paged-3');
    const sent = JSON.stringify(turns[2].request.messages);
    expect(sent).toContain(outcome === 'invalid' ? '第一项决定已确认。' : '前两项决定已确认。');
    expect(sent.includes(history[2])).toBe(outcome === 'invalid');
    expect(sent).toContain('最新答复');
    expect(sent).toContain(query);
    expect(messages.get('paged-0')?.content).toBe(history[0]);
    await act(async () => { finish(turns[2], 1, '已继续。'); await turn.done; });
  });

  it('continues past two committed history batches when a smaller model still cannot fit the conversation', async () => {
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId!;
    const original = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (cmd, args) => {
      const result = await original(cmd, args);
      return cmd === 'desktop_runtime_context_budget'
        ? { ...result as object, maxContextTokens: 32_000, effectiveOutputReserveTokens: 8_000 } : result;
    });
    for (let i = 0; i < 4; i++) for (const role of ['user', 'assistant'] as const) {
      const id = `batch-${i}-${role}`;
      messages.set(id, { id, conversationId, role, content: id + (role === 'assistant' ? '甲'.repeat(12_000) : ''),
        status: 'completed', createdAt: i * 2 + Number(role === 'assistant') + 1, attachments: [], toolCalls: [] });
    }
    const turn = await start('请继续原来的工作');
    for (let i = 0; i < 3; i++) {
      expect(turns[i].request.usageContext).toBe('system_internal');
      const body = JSON.stringify(turns[i].request.messages);
      expect(body).toContain(`batch-${i}-assistant`);
      expect(body).not.toContain('请继续原来的工作');
      if (i) expect(body).not.toContain(`batch-${i - 1}-assistant`);
      await act(async () => {
        finish(turns[i], 1, `已确认决定 ${i}`);
        await vi.waitFor(() => expect(turns).toHaveLength(i + 2));
      });
      expect(summaries.get(conversationId)?.throughMessageId).toBe(`batch-${i}-assistant`);
    }
    expect(turns[3].request.usageContext).toBe('chat');
    expect(JSON.stringify(turns[3].request.messages)).toContain('batch-3-assistant');
    expect(JSON.stringify(turns[3].request.messages)).toContain('已确认决定 2');
    await act(async () => { finish(turns[3], 1, '已继续'); await turn.done; });
  });

  it('only advances the cursor after every page, reusing confirmed pages after cancellation', async () => {
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId!;
    for (const [index, content] of ['原始要求' + '甲'.repeat(140_000) + '不可丢失的尾部', '已完成', '最新问题', '最新决定'].entries()) {
      const id = 'split-' + index;
      messages.set(id, { id, conversationId, role: index % 2 ? 'assistant' : 'user', content,
        status: 'completed', createdAt: index + 1, attachments: [], toolCalls: [] });
    }
    const turn = await start('请继续原来的工作');
    expect(turn.t.request.usageContext).toBe('system_internal');
    expect(JSON.stringify(turn.t.request.messages)).toContain('原始要求');
    await act(async () => {
      finish(turn.t, 1, '第一段已经归纳');
      await vi.waitFor(() => expect(turns).toHaveLength(2));
    });
    expect(argsFor('chat_upsert_summary')).toHaveLength(0);
    await act(async () => {
      await hook.stop();
      turns[1].native.reject(new Error('Agent 请求已取消'));
      await turn.done;
    });
    expect(summaries.has(conversationId)).toBe(false);
    expect(turns).toHaveLength(2);
    const resumed = await start('继续处理');
    expect(resumed.t.request.usageContext).toBe('system_internal');
    const last = JSON.stringify(resumed.t.request.messages);
    expect(last).toContain('第一段已经归纳');
    expect(last).toContain('不可丢失的尾部');
    expect(last).not.toContain('原始要求' + '甲'.repeat(10));
    await act(async () => {
      finish(resumed.t, 1, '完整交接摘要');
      await vi.waitFor(() => expect(turns).toHaveLength(4));
    });
    expect(summaries.get(conversationId)?.throughMessageId).toBe('split-1');
    expect(messages.get('split-0')?.content).toContain('甲'.repeat(140_000));
    expect(turns[3].request.usageContext).toBe('chat');
    await act(async () => { finish(turns[3], 1, '已继续'); await resumed.done; });
  });

  it('compacts long desktop history before the next model request and keeps original messages', async () => {
    await renderRuntime('chat');
    const conversationId = hook.activeConversationId!;
    for (let n = 1; n <= 38; n++) {
      const id = `long-history-${n}`;
      messages.set(id, { id, conversationId, role: n % 2 ? 'user' : 'assistant', content: `long-marker-${n}` + (n === 1 ? '' : '设计约束'.repeat(700)),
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
    expect(argsFor('desktop_runtime_context_budget').slice(-1)[0]).toMatchObject({ conversationId, model: t.request.model, refresh: true });
    expect(argsFor('desktop_dsh_turn').slice(-1)[0]).toMatchObject({ expectedContextAccountKey: 'a'.repeat(64) });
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
