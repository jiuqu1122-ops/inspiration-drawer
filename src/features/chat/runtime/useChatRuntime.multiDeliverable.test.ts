// @ts-expect-error Vitest runs in Node; the browser tsconfig intentionally has no Node types.
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
// @ts-expect-error Vitest-only temporary directory, not a browser dependency.
import { tmpdir } from 'node:os';
// @ts-expect-error Vitest-only platform paths, not a browser dependency.
import { basename, join } from 'node:path';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGeneratedFilesFromToolCall, type ChatMessage } from '../model/chatTypes';
import { createInspirationChatToolExecutor } from '../tools/inspirationChatToolExecutor';
import { MAX_LOCAL_FILE_OUTPUTS } from './chatDeliveryLedger';
import type { ChatProviderToolCall } from './chatStream';
import type { DshTurnRequest } from './dshTurnClient';
import { createDshTestTransport, type DshTestModelResult } from './testSupport/dshTestTransport';
import { useChatRuntime } from './useChatRuntime';

// Real sendMessage, tool selection, routing, executor, message serialization and file-card selector.
// Only the provider/IPC, hook lifecycle and memory are synthetic. The Native write/present stand-ins
// write exact UTF-8 TXT/CSV content. This does not exercise Rust, Office renderers, UI or billing.
const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: ipc.invoke, Channel: (await import('./testSupport/dshTestTransport')).DshTestChannel,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('react', () => ({
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    let value = typeof initial === 'function' ? initial() : initial;
    return [value, (next: unknown) => { value = typeof next === 'function' ? next(value) : next; }];
  },
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock('../../designMemory/context', async original => ({
  ...await original<typeof import('../../designMemory/context')>(),
  recallDesignMemoryForTurn: async () => null,
  validateDesignMemoryMessages: async () => {},
  designMemoryKindsInMessages: () => [],
  getDesignMemoryTurnReport: () => null,
}));
vi.mock('../../designMemory/sources', () => ({
  rememberExplicitChatDesign: async () => {},
  designMemoryProjectId: (id: string) => id,
  beginChatDesignSummaryMemory: async () => null,
  completeChatDesignSummaryMemory: async () => {},
}));

type TextFile = { fileName: string; format: 'txt' | 'csv'; content: string };
const file = (fileName: string, format: TextFile['format'], content: string): TextFile => ({ fileName, format, content });
const create = (id: string, item: TextFile, _deliveryPlan?: string[]): ChatProviderToolCall => ({
  id, name: 'write', arguments: JSON.stringify({ file_path: item.fileName, content: item.content }),
});
const finish = (summary: string): ChatProviderToolCall => ({
  id: 'finish-delivery', name: 'finish_task', arguments: JSON.stringify({ summary }),
});
type ToolSchema = {
  required?: string[];
  properties: Record<string, { type?: string | string[]; items?: { type: string } }>;
};
type OfferedFunction = { name: string; parameters: ToolSchema };
const offeredFunctions = (request: DshTurnRequest) => request.tools.map(tool => tool.function as OfferedFunction);
const messages = new Map<string, ChatMessage>();
const provider = vi.fn<(_request: DshTurnRequest) => DshTestModelResult | Promise<DshTestModelResult> | undefined>();
const otherTool = vi.fn(async () => { throw new Error('Unexpected non-file tool'); });
const falseClaim = '所有文件均已交付，请直接下载。';
let directory: string;
let verificationMode: 'available' | 'unavailable' | 'failed' | 'by-content';
let verificationAccount: string;
let budgetMode: 'available' | 'unavailable' | 'wrong-account';
let admittedContextTokens: number;
const namesOnDisk = (): Promise<string[]> => readdir(directory);

// Actual SDK write overwrites its exact path; present reads that file independently.
async function writeTextReceipt({ fileName, format, content }: TextFile) {
  if (basename(fileName) !== fileName || !['txt', 'csv'].includes(format) || typeof content !== 'string') {
    throw new Error('Expected a plain TXT/CSV file request');
  }
  const path = join(directory, fileName);
  let before: string | null = null;
  try { before = await readFile(path, 'utf8'); } catch { /* A new SDK path has no previous text. */ }
  const bytes = new TextEncoder().encode(content);
  await writeFile(path, bytes);
  return { path, operation: before === null ? 'create' : 'update', before, after: content };
}
const nativeCreate = vi.fn<(request: TextFile) => Promise<Awaited<ReturnType<typeof writeTextReceipt>> | { files: never[] }>>(writeTextReceipt);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'drawer-multi-delivery-'));
  verificationMode = 'available'; verificationAccount = 'a'.repeat(64);
  budgetMode = 'available'; admittedContextTokens = 128_000;
  messages.clear();
  nativeCreate.mockReset();
  otherTool.mockClear();
  provider.mockReset();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal('window', { setTimeout: () => 1, clearTimeout: () => {}, dispatchEvent: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const transport = createDshTestTransport({
    forward: provider,
    async fallback(command, args) {
      switch (command) {
        case 'desktop_runtime_verification_scope': return { accountId: verificationAccount, conversationId: args.conversationId };
        case 'desktop_runtime_context_budget': {
          if (budgetMode === 'unavailable') throw new Error('401 budget authorization failed');
          return { accountId: budgetMode === 'wrong-account' ? 'b'.repeat(64) : verificationAccount, model: args.model, canonicalModelId: args.model,
            maxContextTokens: admittedContextTokens, effectiveOutputReserveTokens: 4_096, capacitySource: 'canonical-route-min', capacityRevision: 'fixture-v1' };
        }
        case 'desktop_runtime_verify_artifact': {
          if (verificationMode === 'unavailable') throw new Error('Native readback unavailable');
          // Independent re-open of the actual TXT/CSV fixture; never echo expectedRevision.
          try {
            const bytes = new Uint8Array(await readFile(String(args.reference)));
            const observedRevision = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
            new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            return { reference: args.reference, observedRevision, exists: true, readable: verificationMode !== 'failed', format: args.format,
              parsed: verificationMode !== 'by-content' || new TextDecoder().decode(bytes).endsWith('</svg>') };
          } catch { return { reference: args.reference, exists: false, readable: false }; }
        }
        case 'desktop_harness_permission': return 'workspace';
        case 'chat_create_file': throw new Error('Desktop legacy file path must not run');
        case 'desktop_harness_capability': {
          const request = args.request;
          if (request.operation === 'product_office_catalog') return { accountId: verificationAccount, projectRevision: 'native-files',
            tools: ['write', 'read', 'present', 'run_command'].map(name => ({ name, description: `Native ${name}`, provider: 'dsh-native',
              requiredLevel: ['read','present'].includes(name) ? 'read' : 'write', parameters: { type: 'object', additionalProperties: false,
                properties: name === 'write' ? { file_path: { type: 'string' }, content: { type: 'string' } }
                  : { files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
                required: name === 'write' ? ['file_path','content'] : ['files'] } })) };
          if (request.operation === 'product_office_execute' && request.name === 'write') {
            const { file_path, content } = request.args;
            return nativeCreate({ fileName: file_path, content, format: file_path.endsWith('.csv') ? 'csv' : 'txt' });
          }
          if (request.operation === 'product_office_execute' && request.name === 'present') return { files: await Promise.all(request.args.files.map(async ({ path: name }: { path: string }) => {
            const path = join(directory, name); const bytes = await readFile(path);
            return { path, name, bytes: bytes.length };
          })) };
          return null;
        }
        case 'chat_upsert_message': {
          const snapshot = structuredClone(args.message as ChatMessage);
          messages.set(snapshot.id, snapshot);
          return snapshot;
        }
        case 'chat_list_messages': return { messages: [...messages.values()], hasMore: false };
        case 'chat_upsert_conversation': return args.conversation;
        case 'chat_upsert_tool_call': return args.call;
        case 'github_skills_request': return [];
        default: return null;
      }
    },
  });
  ipc.invoke.mockReset().mockImplementation(transport.invoke);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all((await namesOnDisk()).map(name => unlink(join(directory, name))));
  await rmdir(directory);
});

async function send(userText: string, calls: ChatProviderToolCall[], content = '', followUps?: DshTestModelResult[]) {
  provider.mockReturnValueOnce({ content, toolCalls: presentWrittenFiles(calls) });
  // Without a declaration the model must continue; declared budgets have no spare model reply.
  const closing = { content: content || 'The requested file operation has finished.', toolCalls: [] };
  for (const next of followUps ?? (calls.length && !calls.some(c => c.name === 'finish_task') ? [closing] : [])) {
    provider.mockReturnValueOnce({ ...next, toolCalls: presentWrittenFiles(next.toolCalls) });
  }
  const executeTool = createInspirationChatToolExecutor({
    createFile: request => invoke('chat_create_file', { request }),
    executeExistingTool: otherTool, generateMedia: otherTool, searchWeb: otherTool, listWorkflowDescriptors: () => [],
  });
  const runtime = useChatRuntime({ model: 'default', approvalMode: 'auto', productProfile: 'chat', executeTool });
  expect(await runtime.sendMessage(userText)).toBe(true);
  expect(offeredFunctions(provider.mock.calls[0][0]).map(tool => tool.name)).toContain('write');
  expect(offeredFunctions(provider.mock.calls[0][0]).map(tool => tool.name)).not.toContain('create_file');
  expect(otherTool).not.toHaveBeenCalled();
  // ACKs are journal receipts, never extra forwards. A real model receipt gets exactly one.
  const acknowledged = ipc.invoke.mock.calls.filter(([command]) => command === 'agent_ack_wallet_task');
  expect(acknowledged.map(([,args]) => args.requestId)).toEqual(provider.mock.calls.map(([request]) => request.requestId));
  const assistant = [...messages.values()].reverse().find(message => message.role === 'assistant');
  expect(assistant, 'persisted assistant message').toBeDefined();
  if ([calls, ...(followUps ?? []).map(result => result.toolCalls)].some(batch => batch.some(c => c.name === 'finish_task'))) {
    const handoffs = ipc.invoke.mock.calls.filter(([command]) => command === 'desktop_dsh_tool_result');
    const [, terminal] = handoffs[handoffs.length - 1] ?? [];
    expect(terminal).toMatchObject({ callId: 'finish-delivery', isError: false, output: { summary: expect.any(String) } });
    expect(assistant!.content).toBe(terminal.output.summary);
  }
  return assistant!;
}

const attemptedNames = () => nativeCreate.mock.calls.map(([request]) => request.fileName);
const verificationRuntime = () => useChatRuntime({ model: 'default', approvalMode: 'auto', productProfile: 'chat', executeTool: createInspirationChatToolExecutor({
  createFile: request => invoke('chat_create_file', { request }), executeExistingTool: otherTool, generateMedia: otherTool,
  searchWeb: otherTool, listWorkflowDescriptors: () => [],
}) });

// These explicit provider fixtures use ordinary SDK calls: write each source,
// present each independent path, then finish. No legacy writer is dispatched.
function presentWrittenFiles(calls: ChatProviderToolCall[]) {
  const alreadyPresented = new Set(calls.filter(c => c.name === 'present').flatMap(c => JSON.parse(c.arguments).files.map((file: { path: string }) => file.path)));
  const files = [...new Set(calls.filter(c => c.name === 'write').map(c => JSON.parse(c.arguments).file_path as string))].filter(path => !alreadyPresented.has(path));
  const present = files.map(path => ({ id: `${calls.find(c => c.name === 'write' && JSON.parse(c.arguments).file_path === path)!.id}-present`,
    name: 'present', arguments: JSON.stringify({ files: [{ path }] }) }));
  return [...calls.filter(c => c.name !== 'finish_task'), ...present, ...calls.filter(c => c.name === 'finish_task')];
}

describe('actual main Runtime verification gate', () => {
  const diagnosis = { content: '核验未通过。已保留原文件。', toolCalls: [] };
  const expectReadOnlyDiagnosis = (rounds: number, originalTurns = 1) => {
    expect(provider).toHaveBeenCalledTimes(rounds + 1);
    const request = provider.mock.calls[rounds][0];
    const turns = ipc.invoke.mock.calls.filter(([command]) => command === 'desktop_dsh_turn').map(([, args]) => args);
    expect(turns).toHaveLength(originalTurns + 1);
    expect(turns[originalTurns].request.requestId).toBe(request.requestId);
    expect(turns[originalTurns].conversationId).toBe(turns[0].conversationId);
    expect(turns.slice(0, -1).map(turn => turn.request.requestId)).not.toContain(request.requestId);
    expect(request.model).toBe(provider.mock.calls[0][0].model);
    const receipt = JSON.parse(String(request.messages[1].content));
    expect(receipt.observation).toContain('验证失败');
    expect(request.tools).toEqual([]);
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error');
    expect(assistant.content).toContain(receipt.observation);
    expect(assistant.content).toContain(diagnosis.content);
    expect(otherTool).not.toHaveBeenCalled();
  };

  it('snapshots the Native canonical budget and sends the actual composed manifest', async () => {
    admittedContextTokens = 96_000;
    provider.mockReturnValueOnce({ content: '普通回复', toolCalls: [] });
    await verificationRuntime().sendMessage('解释保存步骤。');
    const start = ipc.invoke.mock.calls.find(([command]) => command === 'desktop_dsh_turn')![1];
    expect(start.contextManifest.initial.budget.maxTokens).toBe(96_000);
    expect(start.expectedContextAccountKey).toBe('a'.repeat(64));
    expect(start.contextManifest.initial.budget.reservedTokens).toBeGreaterThanOrEqual(12_096);
    expect(start.contextManifest.initial.sources.some((source: { layer: string }) => source.layer === 'task')).toBe(true);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each(['unavailable', 'wrong-account'] as const)('fails closed before a paid provider when Native budget is %s', async mode => {
    budgetMode = mode;
    await verificationRuntime().sendMessage('请生成 report.txt。');
    expect(provider).not.toHaveBeenCalled(); expect(nativeCreate).not.toHaveBeenCalled();
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error');
  });

  it('keeps the ordinary file and agent response when the independent desktop probe is unavailable', async () => {
    verificationMode = 'unavailable';
    const target = file('report.txt', 'txt', 'Actual bytes survive');
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', target)]) })
      .mockReturnValueOnce({ content: 'report.txt 已保存。', toolCalls: [] });
    await verificationRuntime().sendMessage('请生成 report.txt。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant).toMatchObject({ status: 'completed', content: 'report.txt 已保存。' });
    expect(assistant.toolCalls.flatMap(getGeneratedFilesFromToolCall)).toHaveLength(1);
    expect(ipc.invoke.mock.calls.filter(([command]) => command === 'desktop_runtime_verify_artifact')).toHaveLength(0);
    expect(provider).toHaveBeenCalledTimes(2); expect(nativeCreate).toHaveBeenCalledTimes(1);
  });

  it('blocks a specialized output after an unavailable probe without resubmitting the settled file operation', async () => {
    verificationMode = 'unavailable';
    const target = file('report.svg', 'txt', '<svg><text>Actual bytes survive</text></svg>');
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', target)]) })
      .mockReturnValueOnce({ content: falseClaim, toolCalls: [] });
    await verificationRuntime().sendMessage('请生成 report.svg。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error'); expect(assistant.content).toContain('先查询原文件');
    expect(assistant.content).not.toContain(falseClaim);
    expect(provider).toHaveBeenCalledTimes(2); expect(nativeCreate).toHaveBeenCalledTimes(1);
    expect(await namesOnDisk()).toHaveLength(1);
  });

  it('rejects finish_task on missing readback and preserves the actual settled file receipt', async () => {
    verificationMode = 'unavailable';
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', file('report.svg', 'txt', '<svg/>')), finish(falseClaim)]) });
    await verificationRuntime().sendMessage('请生成 report.svg。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error'); expect(assistant.content).toContain('查询原文件');
    expect(assistant.toolCalls.find(c => c.toolName === 'finish_task')).toMatchObject({ status: 'error', resultJson: expect.stringContaining('runtime_verification') });
    expect(assistant.toolCalls.flatMap(getGeneratedFilesFromToolCall)).toHaveLength(1);
    expect(provider).toHaveBeenCalledTimes(1); expect(nativeCreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['finish_task', 'changed', '画布节点版本'], ['reply', 'changed', '画布节点版本'],
    ['finish_task', 'missing', '未找到预期节点'], ['reply', 'missing', '未找到预期节点'],
  ])('stops after %s on a %s node while reporting only the verified template', async (ending, conflict, reason) => {
    let canvasReads = 0, saves = 0;
    const runtime = useChatRuntime({ model: 'default', productProfile: 'chat', approvalMode: 'auto', getActiveCanvasId: () => 'canvas-A',
      executeTool: async (name, _args, context) => {
        if (name === 'create_workflow') {
          saves++;
          return { nodeId: 'module', workflowId: 'template' };
        }
        if (name === 'app_get_context' && context.hostReadback) {
          if (canvasReads && conflict === 'missing') return { canvas: { nodeCount: 0, nodes: [] } };
          const inputs = ++canvasReads === 1 ? ['source'] : ['changed-by-another-editor'];
          return { canvas: { nodeCount: 1, nodes: [{ id: 'module', inputs }] } };
        }
        if (name === 'list_workflows' && context.hostReadback) {
          return { workflowId: 'template', totalNodes: 1, offset: 0, nodes: [{ id: 'image', inputs: [] }] };
        }
        throw new Error('Unexpected tool ' + name);
      } });
    provider.mockReturnValueOnce({ content: '', toolCalls: [{ id: 'save', name: 'create_workflow',
      arguments: JSON.stringify({ label: '示例', steps: [{ id: 'image', type: 'image-generator', label: '生成', prompt: '森林' }] }) }] })
      .mockReturnValueOnce(ending === 'finish_task' ? { content: '', toolCalls: [finish(falseClaim)] } : { content: falseClaim, toolCalls: [] });
    const sent = runtime.sendMessage('创建工作流，只要一个生成森林图片的步骤。');
    const pending = () => [...messages.values()].flatMap(message => message.toolCalls).find(call => call.status === 'awaiting-approval');
    await vi.waitFor(() => expect(pending()?.toolName).toBe('create_workflow'));
    await runtime.resolveToolApproval(pending()!.id, true);
    await sent;
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error');
    expect(assistant.content).toContain('工作流已保存到目录并通过回读');
    expect(assistant.content).toContain(reason);
    expect(assistant.content).not.toContain(falseClaim);
    expect(saves).toBe(1);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(ipc.invoke.mock.calls.filter(([command]) => command === 'desktop_dsh_turn')).toHaveLength(1);
    if (ending === 'finish_task') {
      expect(ipc.invoke.mock.calls.find(([command, args]) => command === 'desktop_dsh_tool_result' && args.callId === 'finish-delivery')?.[1])
        .toMatchObject({ isError: true, output: { kind: 'runtime_verification', nextAction: 'reconcile' } });
    }
  });

  it('does not apply a verification repair budget during ordinary work', async () => {
    for (const query of ['read', 'present', 'write', 'edit']) provider.mockReturnValueOnce({ content: '', toolCalls: [
      { id: 'search-' + query, name: 'search_tools', arguments: JSON.stringify({ query }) },
    ] });
    provider.mockReturnValueOnce({ content: '已核对工具。', toolCalls: [] });
    await verificationRuntime().sendMessage('检查一下可用工具。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('completed');
    expect(assistant.toolCalls.filter(c => c.toolName === 'search_tools' && c.status === 'completed')).toHaveLength(4);
    expect(provider).toHaveBeenCalledTimes(5);
  });

  it.each(['finish_task', 'reply', 'continuous'])('keeps correcting different failed files while fresh checks progress (%s)', async ending => {
    verificationMode = 'by-content';
    const names = ['first.svg', 'second.svg', 'third.svg', 'fourth.svg'];
    const close = (i: number) => ending === 'finish_task'
      ? { content: '', toolCalls: [{ ...finish('文件已完成。'), id: 'close-' + i }] }
      : { content: '文件已完成。', toolCalls: [] };
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles(names.map((name, i) => create('start-' + i, file(name, 'txt', '<svg>')))) })
      .mockReturnValueOnce(close(0));
    names.forEach((name, i) => {
      provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('fix-' + i, file(name, 'txt', '<svg>fixed</svg>'))]) });
      if (ending !== 'continuous' || i === names.length - 1) provider.mockReturnValueOnce(close(i + 1));
    });
    await verificationRuntime().sendMessage('请生成四个 SVG 文件。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status, assistant.content).toBe('completed');
    expect(attemptedNames()).toEqual([...names, ...names]);
    expect(provider).toHaveBeenCalledTimes(ending === 'continuous' ? 7 : 10);
    for (const name of names) expect(await readFile(join(directory, name), 'utf8')).toBe('<svg>fixed</svg>');
  });

  it('allows diagnosis, then an actual correction, and presents repaired sources in separate batches', async () => {
    verificationMode = 'by-content';
    const write = (name: string, valid = false) => create((valid ? 'fix-' : 'make-') + name, file(name, 'txt', valid ? '<svg>fixed</svg>' : '<svg>'));
    const first = write('one.svg', true), second = write('two.svg', true);
    const step = (...toolCalls: ChatProviderToolCall[]) => provider.mockReturnValueOnce({ content: '', toolCalls });
    step(...presentWrittenFiles([write('one.svg'), write('two.svg')]));
    step(finish(falseClaim));
    for (const query of ['write', 'present']) step({ id: 'search-' + query, name: 'search_tools', arguments: JSON.stringify({ query }) });
    step(first);
    step(presentWrittenFiles([first])[1]);
    step(second);
    step(presentWrittenFiles([second])[1]);
    provider.mockReturnValueOnce({ content: '两个文件已修正。', toolCalls: [] });
    await verificationRuntime().sendMessage('请生成 one.svg 和 two.svg。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status, assistant.content).toBe('completed');
    expect(attemptedNames()).toEqual(['one.svg', 'two.svg', 'one.svg', 'two.svg']);
    expect(assistant.toolCalls.filter(c => c.toolName === 'present' && c.status === 'completed')).toHaveLength(4);
    expect(provider).toHaveBeenCalledTimes(9);
  });

  it('does not reset a failed check for a new call ID and changed bytes', async () => {
    verificationMode = 'by-content';
    const write = (id: string) => ({ content: '', toolCalls: presentWrittenFiles([create(id, file('one.svg', 'txt', '<svg>' + id))]) });
    provider.mockReturnValueOnce(write('start')).mockReturnValueOnce({ content: falseClaim, toolCalls: [] })
      .mockReturnValueOnce(write('different')).mockReturnValueOnce({ content: falseClaim, toolCalls: [] });
    await verificationRuntime().sendMessage('请生成 one.svg。');
    expect([...messages.values()].filter(m => m.role === 'assistant').pop()?.status).toBe('error');
    expect(provider).toHaveBeenCalledTimes(4);
    expect(attemptedNames()).toEqual(['one.svg', 'one.svg']);
  });

  it.each(['unrelated', 'passed', 'external'])('rejects unsafe repair of a %s file before the first sibling can write', async mode => {
    verificationMode = 'by-content';
    const write = (id: string, name: string, data: string) => create(id, file(name, 'txt', data));
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([
      write('bad', 'bad.svg', '<svg>'), write('good', 'good.svg', '<svg>original</svg>'),
    ]) }).mockReturnValueOnce({ content: '', toolCalls: [finish(falseClaim)] })
      .mockImplementationOnce(async () => {
        if (mode === 'external') await writeFile(join(directory, 'bad.svg'), 'user edit');
        return { content: '', toolCalls: [write('fix', 'bad.svg', '<svg>fixed</svg>'),
          ...(mode === 'external' ? [] : [write('stray', mode === 'passed' ? 'good.svg' : 'other.svg', '<svg>bad</svg>')])] };
      }).mockReturnValueOnce(diagnosis);
    await verificationRuntime().sendMessage('请生成 bad.svg 和 good.svg。');
    expect(attemptedNames()).toEqual(['bad.svg', 'good.svg']);
    expect(await readFile(join(directory, 'bad.svg'), 'utf8')).toBe(mode === 'external' ? 'user edit' : '<svg>');
    expect(await readFile(join(directory, 'good.svg'), 'utf8')).toBe('<svg>original</svg>');
    expectReadOnlyDiagnosis(3);
  });

  it('returns only one automatic repair request for an unchanged host failure with the original goal', async () => {
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', file('report.svg', 'txt', '<svg/>'))]) })
      .mockImplementationOnce(() => { verificationMode = 'failed'; return { content: falseClaim, toolCalls: [] }; })
      .mockImplementationOnce(request => {
        expect(JSON.stringify(request.messages)).toContain('readable');
        expect(JSON.stringify(request.messages)).toContain('请生成 report.svg');
        expect(JSON.stringify(request.messages)).toContain('更新任务计划');
        return { content: falseClaim, toolCalls: [] };
      });
    await verificationRuntime().sendMessage('请生成 report.svg。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error'); expect(assistant.content).toContain('验证失败');
    expect(provider).toHaveBeenCalledTimes(3); expect(nativeCreate).toHaveBeenCalledTimes(1);
  });

  it.each(['finish_task', 'reply'])('shares a single repair across rejected finish_task and %s', async ending => {
    verificationMode = 'failed';
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', file('report.svg', 'txt', '<svg/>')), finish(falseClaim)]) })
      .mockReturnValueOnce(ending === 'finish_task' ? { content: '', toolCalls: [{ ...finish('不同的结束摘要'), id: 'finish-again' }] }
        : { content: falseClaim, toolCalls: [] });
    await verificationRuntime().sendMessage('请生成 report.svg。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error'); expect(assistant.content).toContain('验证失败');
    expect(provider).toHaveBeenCalledTimes(2); expect(nativeCreate).toHaveBeenCalledTimes(1);
  });

  it('retains the failed verification receipt without treating it as an outstanding error after a successful recheck', async () => {
    verificationMode = 'failed';
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', file('report.svg', 'txt', '<svg/>')), finish(falseClaim)]) })
      .mockImplementationOnce(() => {
        verificationMode = 'available';
        return { content: '', toolCalls: [{ ...finish('report.svg 已通过核验。'), id: 'finish-verified' }] };
      });
    await verificationRuntime().sendMessage('请生成 report.svg。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant).toMatchObject({ status: 'completed', content: 'report.svg 已通过核验。' });
    expect(assistant.toolCalls.filter(c => c.toolName === 'finish_task').map(c => c.status)).toEqual(['error', 'completed']);
    expect(provider).toHaveBeenCalledTimes(2); expect(nativeCreate).toHaveBeenCalledTimes(1);
  });

  it.each(['finish_task', 'reply'])('bounds search batches after a rejected %s, before the next tool dispatch', async ending => {
    verificationMode = 'failed';
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', file('report.svg', 'txt', '<svg/>'))]) })
      .mockReturnValueOnce(ending === 'finish_task' ? { content: '', toolCalls: [finish(falseClaim)] } : { content: falseClaim, toolCalls: [] });
    for (const query of ['read', 'present', 'write']) provider.mockReturnValueOnce({ content: '', toolCalls: [
      { id: 'search-' + query, name: 'search_tools', arguments: JSON.stringify({ query }) },
    ] });
    provider.mockReturnValueOnce(diagnosis);
    await verificationRuntime().sendMessage('请生成 report.svg。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error'); expect(assistant.content).toContain('验证失败');
    expect(assistant.toolCalls.filter(c => c.toolName === 'search_tools' && c.status === 'completed')).toHaveLength(2);
    // A rejected final text already closed its DSH turn before the bounded repair.
    expectReadOnlyDiagnosis(5, ending === 'reply' ? 2 : 1);
    expect(nativeCreate).toHaveBeenCalledTimes(1);
    expect(ipc.invoke.mock.calls.filter(([command]) => command === 'agent_ack_wallet_task').map(([, args]) => args.requestId))
      .toEqual(provider.mock.calls.map(([request]) => request.requestId));
  });

  it('rejects the whole repair batch before dispatching a write alongside an unrelated command', async () => {
    verificationMode = 'failed';
    const original = file('report.svg', 'txt', '<svg/>');
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', original), finish(falseClaim)]) })
      .mockReturnValueOnce({ content: '', toolCalls: [create('rewrite', { ...original, content: '<svg>changed</svg>' }),
        { id: 'command', name: 'run_command', arguments: JSON.stringify({ command: 'echo unrelated' }) }] })
      .mockReturnValueOnce(diagnosis);
    await verificationRuntime().sendMessage('请生成 report.svg。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error'); expect(assistant.content).toContain('验证失败');
    expectReadOnlyDiagnosis(2);
    expect(nativeCreate).toHaveBeenCalledTimes(1);
    expect(await readFile(join(directory, original.fileName), 'utf8')).toBe(original.content);
    expect(ipc.invoke.mock.calls.some(([command, args]) => command === 'desktop_harness_capability'
      && args.request.operation === 'product_office_execute' && args.request.name === 'run_command')).toBe(false);
  });

  it('keeps account A admission when account B appears after the actual file write', async () => {
    nativeCreate.mockImplementationOnce(async request => { const result = await writeTextReceipt(request); verificationAccount = 'account-B'; return result; });
    provider.mockReturnValueOnce({ content: '', toolCalls: presentWrittenFiles([create('write', file('report.txt', 'txt', 'A receipt'))]) })
      .mockReturnValueOnce({ content: falseClaim, toolCalls: [] });
    await verificationRuntime().sendMessage('请生成 report.txt。');
    const assistant = [...messages.values()].filter(m => m.role === 'assistant').pop()!;
    expect(assistant.status).toBe('error'); expect(assistant.content).toContain('查询原文件');
    expect(nativeCreate).toHaveBeenCalledTimes(1); expect(provider).toHaveBeenCalledTimes(2);
    expect(await namesOnDisk()).toHaveLength(1);
  });
});

async function expectVisibleFiles(assistant: ChatMessage, expected: TextFile[]) {
  // Use the same selector as ChatMessage, not the provider arguments or the fake's return values.
  const cards = assistant.toolCalls.flatMap(getGeneratedFilesFromToolCall);
  expect(cards.map(card => card.name).sort()).toEqual(expected.map(item => item.fileName).sort());
  expect(cards.map(card => card.path).sort()).toEqual((await namesOnDisk()).map(name => join(directory, name)).sort());
  for (const item of expected) {
    const card = cards.find(card => card.name === item.fileName)!;
    expect(card.format).toBe(item.format);
    const bytes = new Uint8Array(await readFile(card.path));
    expect(card.size).toBe(bytes.byteLength);
    expect(bytes).toEqual(new TextEncoder().encode(item.content));
  }
}
function expectPartial(assistant: ChatMessage, missingNames: string[]) {
  // Check what the user is told, not one particular summary template. A generic error is not enough.
  expect(assistant.status, assistant.content).toBe('error');
  expect(assistant.content).toMatch(/部分|已(?:成功|生成|交付|完成|保存|保留)|partial|retained|saved/i);
  expect(assistant.content).toMatch(/部分|失败|未(?:全部|完成|交付|生成|提交|执行)|缺少|上限|超限|incomplete|partial|missing|failed|limit/i);
  for (const name of missingNames) expect(assistant.content).toContain(name);
  expect(assistant.content).not.toContain(falseClaim);
  expect(assistant.content).not.toMatch(/^\s*(?:\*\*)?(?:生成完成|全部完成|全部交付完成)(?:\*\*)?[！!。\s]*$/m);
}

describe('independent Native write/present deliveries through the chat runtime', () => {
  it('preserves the official Native write schema without adding legacy template or deliveryPlan fields', async () => {
    await send('请为骑行活动生成可下载的文件。', [], '需要做路线表还是补给说明？');
    const schema = offeredFunctions(provider.mock.calls[0][0]).find(t => t.name === 'write')!.parameters;
    expect(schema.required).toEqual(['file_path', 'content']);
    expect(schema.required).not.toContain('deliveryPlan');
    expect(schema.properties).not.toHaveProperty('deliveryPlan');
    expect(schema.properties).not.toHaveProperty('presentation');
  });

  it('delivers both formats when the response is the reverse of the declared plan', async () => {
    const guide = file('观测须知.txt', 'txt', '20:15 集合。请用红光手电，不要直照镜头。');
    const slots = file('镜位轮值.csv', 'csv', '时段,镜位,负责人\r\n20:30,A,小周\r\n21:00,B,阿黎');
    const assistant = await send('周六有观星活动。请生成两个独立文件：观测须知.txt 给访客，镜位轮值.csv 给志愿者。', [
      create('roster', slots, [guide.fileName, slots.fileName]), create('visitor-note', guide), finish('观测须知和镜位轮值已交付。'),
    ]);
    expect(attemptedNames().sort()).toEqual([guide.fileName, slots.fileName].sort());
    await expectVisibleFiles(assistant, [guide, slots]);
    expect(assistant.status, assistant.content).toBe('completed');
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('delivers two different names of the same format without any plan', async () => {
    const returned = file('还箱.csv', 'csv', '箱号,归还点\nH3,西库');
    const borrowed = file('领箱.csv', 'csv', '箱号,领用人\nL8,小顾');
    const assistant = await send('展馆撤场，请导出领箱.csv 和还箱.csv 两个文件，分别给两个库房，不要合表。', [
      create('returns', returned), create('loans', borrowed), finish('两个 CSV 文件已交付。'),
    ]);
    expect(attemptedNames().sort()).toEqual([returned.fileName, borrowed.fileName].sort());
    await expectVisibleFiles(assistant, [borrowed, returned]);
    expect(assistant.status).toBe('completed');
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('identifies the unsubmitted plan entry when the user asks for two independent files', async () => {
    const note = file('晚班交接.txt', 'txt', '闭馆前归还钥匙至前台。');
    const missing = '分架盘点.csv';
    const assistant = await send(`图书馆明天盘点旧刊。请分别生成 ${note.fileName} 和 ${missing}，我要把两个文件发给不同的人。`, [
      create('handover-only', note, [missing, note.fileName]), finish(falseClaim),
    ]);
    expect(attemptedNames()).toEqual([note.fileName]);
    await expectVisibleFiles(assistant, [note]);
    expectPartial(assistant, [missing]);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each(['first', 'last'] as const)('keeps the successful sibling when the %s native write fails', async position => {
    const bad = file('校色记录.csv', 'csv', '样张,色差\nC9,1.2');
    const good = file('打样备注.txt', 'txt', 'C9 样张保留，周五取件。');
    nativeCreate.mockImplementation(async request => {
      if (request.fileName === bad.fileName) throw new Error('模拟磁盘写入失败');
      return writeTextReceipt(request);
    });
    const calls = [create('sample-notes', good), create('color-log', bad)];
    const assistant = await send('印厂今天要打样，请把打样备注和校色记录分别保存为 TXT 文件和 CSV 文件。',
      [...(position === 'first' ? calls.reverse() : calls), finish(falseClaim)]);
    expect(attemptedNames().sort()).toEqual([good.fileName, bad.fileName].sort());
    const failed = assistant.toolCalls.find(call => call.toolName === 'write' && JSON.parse(call.argumentsJson).file_path === bad.fileName);
    expect(failed).toMatchObject({ status: 'error', resultJson: expect.stringContaining('模拟磁盘写入失败') });
    await expectVisibleFiles(assistant, [good]);
    expectPartial(assistant, [bad.fileName]);
    expect(assistant.content.split(good.fileName)).toHaveLength(2);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('does not endorse optimistic model prose when a resolved native call produced no file', async () => {
    const rules = file('验台须知.txt', 'txt', '断电后方可拆线。');
    const log = file('通道校验.csv', 'csv', '通道,测量值\nCH4,0.95');
    nativeCreate.mockImplementation(request => request.fileName === log.fileName
      ? Promise.resolve({ files: [] }) : writeTextReceipt(request));
    const assistant = await send('请为实验台交接生成两个独立文件，分别写明验台须知、记录通道读数。', [
      create('bench-rules', rules), create('channel-log', log), finish(falseClaim),
    ], falseClaim);
    expect(attemptedNames().sort()).toEqual([rules.fileName, log.fileName].sort());
    await expectVisibleFiles(assistant, [rules]);
    expectPartial(assistant, [log.fileName]);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('keeps same-path writes as ordinary SDK overwrites without inventing another deliverable or model round', async () => {
    const label = file('捐书标签.txt', 'txt', '捐赠柜 03：儿童绘本');
    const index = file('捐赠索引.csv', 'csv', '柜号,分类\n03,绘本');
    const assistant = await send('为捐书日生成两个独立文件：一个 TXT 标签和一个 CSV 索引，每个只要一份。', [
      create('label-original', label, [label.fileName, index.fileName]), create('label-replayed', label), create('index', index), finish('两份文件已交付。'),
    ]);
    expect(attemptedNames().sort()).toEqual([label.fileName, label.fileName, index.fileName].sort());
    await expectVisibleFiles(assistant, [label, index]);
    expect(assistant.status).toBe('completed');
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('uses ordinary Native paths for %i additional files without adding a legacy writer quota', async overflow => {
    // Use the configured budget only to choose boundary inputs. Neither the writer nor the oracle
    // calls the admission/ledger logic, or assumes which particular file is skipped.
    const count = MAX_LOCAL_FILE_OUTPUTS + overflow;
    const reports = Array.from({ length: count }, (_, i) => file(`样方-${i + 1}.txt`, 'txt', `样方编号：${i + 1}`));
    const assistant = await send(`给苗圃的 ${count} 块样方各生成一个独立的 TXT 记录文件，不能合并。`,
      [...reports.map((item, i) => create(`plot-${i}`, item)), finish(falseClaim)]);
    const attempted = attemptedNames();
    expect(attempted).toHaveLength(count);
    const retained = reports.filter(item => attempted.includes(item.fileName));
    expect(attempted.sort()).toEqual(retained.map(item => item.fileName).sort());
    await expectVisibleFiles(assistant, retained);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(assistant.status).toBe('completed');
  });

  it.each(['请输出 `场次表.csv` 和 `票种说明.txt`。', 'Please generate "场次表.csv" and "票种说明.txt".'])(
    'reconciles an explicit list even when the provider omits its plan: %s', async request => {
      const guide = file('票种说明.txt', 'txt', '学生票需有效证件');
      const assistant = await send(request, [create('only-guide', guide), finish(falseClaim)], falseClaim);
      await expectVisibleFiles(assistant, [guide]);
      expectPartial(assistant, ['场次表.csv']);
      expect(provider).toHaveBeenCalledTimes(1);
    });

  it('does not mistake a quoted instruction inside a document for the user’s delivery count', async () => {
    const note = file('手册.txt', 'txt', '进入菜单，生成三个文件，然后继续。');
    const assistant = await send('请制作一份操作手册，正文写“进入菜单，生成三个文件，然后继续”。', [create('manual', note)]);
    await expectVisibleFiles(assistant, [note]);
    expect(assistant.status).toBe('completed');
  });

  it('does not let a closing model answer invent a download after every write failed', async () => {
    const labels = file('labels.txt', 'txt', 'Warehouse');
    nativeCreate.mockRejectedValue(new Error('磁盘空间不足'));
    const assistant = await send('生成一份可下载的标签文件。', [create('labels', labels)], falseClaim);
    await expectVisibleFiles(assistant, []);
    expect(assistant.status).toBe('error');
    expect(assistant.content).toContain(labels.fileName);
    expect(assistant.content).toContain('磁盘空间不足');
    expect(assistant.content).not.toContain(falseClaim);
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it('stops after the permitted correction without buying a third closing response', async () => {
    const labels = file('labels.txt', 'txt', 'Warehouse');
    nativeCreate.mockRejectedValue(new Error('磁盘只读'));
    const assistant = await send('请生成一个可下载的标签文件。', [create('first', labels)], '', [
      { content: '', toolCalls: presentWrittenFiles([create('try-again', labels), finish(falseClaim)]) },
    ]);
    await expectVisibleFiles(assistant, []);
    expect(assistant.status).toBe('error');
    expect(assistant.content).toContain('磁盘只读');
    expect(assistant.content).not.toContain(falseClaim);
    expect(nativeCreate).toHaveBeenCalledTimes(2);
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it('delivers the corrected file and ends on its second model receipt', async () => {
    const original = file('report.txt', 'txt', 'Draft');
    const corrected = file('report.txt', 'txt', 'Corrected and verified');
    nativeCreate.mockRejectedValueOnce(new Error('Draft rejected'));
    const assistant = await send('Generate report.txt.', [create('first-attempt', original)], '', [
      { content: '', toolCalls: presentWrittenFiles([create('correction', corrected), finish('The corrected report is ready.')]) },
    ]);
    expect(nativeCreate).toHaveBeenCalledTimes(2);
    expect(provider).toHaveBeenCalledTimes(2);
    const feedback = provider.mock.calls[1][0].messages.find(m => m.tool_call_id === 'first-attempt');
    expect(JSON.parse(String(feedback?.content))).toMatchObject({ isError: true, output: { error: expect.stringContaining('Draft rejected') } });
    expect(assistant.status).toBe('completed');
    expect(assistant.content).toBe('The corrected report is ready.');
    await expectVisibleFiles(assistant, [corrected]);
  });

  it('rejects an ambiguous batch atomically when unrelated outputs share one provider call ID', async () => {
    const names = file('names.txt', 'txt', 'Jo');
    const grades = file('grades.csv', 'csv', 'score\n4');
    const assistant = await send('Generate names.txt and grades.csv.', [create('same-id', names), create('same-id', grades)]);
    expect(assistant.status).toBe('error');
    expect(nativeCreate).not.toHaveBeenCalled();
    await expectVisibleFiles(assistant, []);
    expect(ipc.invoke.mock.calls.filter(([cmd]) => cmd === 'desktop_dsh_tool_result')).toHaveLength(0);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('delivers a single file without a plan within the single-request billing budget', async () => {
    const card = file('换水提示.txt', 'txt', '每周二更换展示缸四分之一的水。');
    const assistant = await send('把水族室的换水提示写成一个可下载的 TXT 文件。', [create('care-card', card), finish('换水提示已交付。')]);
    expect(attemptedNames()).toEqual([card.fileName]);
    await expectVisibleFiles(assistant, [card]);
    expect(assistant.status).toBe('completed');
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('continues across ordinary file receipts without an explicit finish and accepts the third model round', async () => {
    const note = file('note.txt', 'txt', 'First item.');
    const list = file('list.csv', 'csv', 'item\n1');
    const answer = 'Both files have now been delivered.';
    const assistant = await send('Generate note.txt and list.csv as separate files.', [create('note', note)], '', [
      { content: '', toolCalls: presentWrittenFiles([create('list', list)]) },
      { content: answer, toolCalls: [] },
    ]);
    expect(provider).toHaveBeenCalledTimes(3);
    const transcripts = provider.mock.calls.map(([request]) => request.messages.filter(m => m.role === 'tool')
      .map(m => JSON.parse(String(m.content))).filter(result => Array.isArray(result.files)).map(result => result.files[0].name));
    expect(transcripts).toEqual([[], [note.fileName], [note.fileName, list.fileName]]);
    expect(assistant.status).toBe('completed');
    expect(assistant.content).toBe(answer);
    await expectVisibleFiles(assistant, [note, list]);
  });
});
