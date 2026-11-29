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
// Only the provider/IPC, hook lifecycle and memory are synthetic. The chat_create_file stand-in
// writes plain UTF-8 TXT / BOM-prefixed CSV. This does not exercise Rust, Office renderers, UI or billing.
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
const create = (id: string, item: TextFile, deliveryPlan?: string[]): ChatProviderToolCall => ({
  id, name: 'create_file', arguments: JSON.stringify({ ...item, deliveryPlan }),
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
const provider = vi.fn<(_request: DshTurnRequest) => DshTestModelResult | undefined>();
const otherTool = vi.fn(async () => { throw new Error('Unexpected non-file tool'); });
const falseClaim = '所有文件均已交付，请直接下载。';
let directory: string;
const namesOnDisk = (): Promise<string[]> => readdir(directory);

// Deliberately no deduplication, quota or deliveryPlan interpretation in this fake. Like native,
// each successful invocation gets its own physical path even if the display names are identical.
async function writeTextReceipt({ fileName, format, content }: TextFile) {
  if (basename(fileName) !== fileName || !['txt', 'csv'].includes(format) || typeof content !== 'string') {
    throw new Error('Expected a plain TXT/CSV file request');
  }
  const id = globalThis.crypto.randomUUID();
  const path = join(directory, `${id}-${fileName}`);
  const bytes = new TextEncoder().encode((format === 'csv' ? '\uFEFF' : '') + content);
  await writeFile(path, bytes, { flag: 'wx' });
  return { files: [{ id, name: fileName, path, format, size: bytes.length }] };
}
const nativeCreate = vi.fn(writeTextReceipt);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'drawer-multi-delivery-'));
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
        case 'desktop_harness_permission': return 'workspace';
        case 'chat_create_file': return nativeCreate(args.request as TextFile);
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
  provider.mockReturnValueOnce({ content, toolCalls: calls });
  // Without a declaration the model must continue; declared budgets have no spare model reply.
  const closing = { content: content || 'The requested file operation has finished.', toolCalls: [] };
  for (const next of followUps ?? (calls.length && !calls.some(c => c.name === 'finish_task') ? [closing] : [])) {
    provider.mockReturnValueOnce(next);
  }
  const executeTool = createInspirationChatToolExecutor({
    createFile: request => invoke('chat_create_file', { request }),
    executeExistingTool: otherTool, generateMedia: otherTool, searchWeb: otherTool, listWorkflowDescriptors: () => [],
  });
  const runtime = useChatRuntime({ model: 'default', approvalMode: 'auto', executeTool });
  expect(await runtime.sendMessage(userText)).toBe(true);
  expect(offeredFunctions(provider.mock.calls[0][0]).map(tool => tool.name)).toContain('create_file');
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
    expect(bytes).toEqual(new TextEncoder().encode((item.format === 'csv' ? '\uFEFF' : '') + item.content));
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

describe('independent create_file deliveries through the chat runtime', () => {
  it('advertises deliveryPlan as optional string[] alongside ordinary required fileName/format', async () => {
    await send('请为骑行活动生成可下载的文件。', [], '需要做路线表还是补给说明？');
    const schema = offeredFunctions(provider.mock.calls[0][0]).find(t => t.name === 'create_file')!.parameters;
    expect(schema.required).toEqual(expect.arrayContaining(['fileName', 'format']));
    expect(schema.required).not.toContain('deliveryPlan');
    const plan = schema.properties.deliveryPlan;
    expect([plan?.type].flat()).toContain('array');
    expect(plan.items).toMatchObject({ type: 'string' });
  });

  it('delivers both formats when the response is the reverse of the declared plan', async () => {
    const guide = file('观测须知.txt', 'txt', '20:15 集合。请用红光手电，不要直照镜头。');
    const slots = file('镜位轮值.csv', 'csv', '时段,镜位,负责人\r\n20:30,A,小周\r\n21:00,B,阿黎');
    const assistant = await send('周六有观星活动。请生成两个独立文件：观测须知.txt 给访客，镜位轮值.csv 给志愿者。', [
      create('roster', slots, [guide.fileName, slots.fileName]), create('visitor-note', guide), finish('观测须知和镜位轮值已交付。'),
    ]);
    expect(attemptedNames().sort()).toEqual([guide.fileName, slots.fileName].sort());
    await expectVisibleFiles(assistant, [guide, slots]);
    expect(assistant.status).toBe('completed');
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
    const assistant = await send('图书馆明天盘点旧刊。请分别生成馆员交接说明 TXT 和逐架盘点清单 CSV，我要把两个文件发给不同的人。', [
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
    const failed = assistant.toolCalls.find(call => call.toolName === 'create_file' && JSON.parse(call.argumentsJson).fileName === bad.fileName);
    expect(failed).toMatchObject({ status: 'error', resultJson: expect.stringContaining('模拟磁盘写入失败') });
    await expectVisibleFiles(assistant, [good]);
    expectPartial(assistant, [bad.fileName]);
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

  it('does not charge another model round or write twice for a replay with a fresh call ID', async () => {
    const label = file('捐书标签.txt', 'txt', '捐赠柜 03：儿童绘本');
    const index = file('捐赠索引.csv', 'csv', '柜号,分类\n03,绘本');
    const assistant = await send('为捐书日生成两个独立文件：一个 TXT 标签和一个 CSV 索引，每个只要一份。', [
      create('label-original', label, [label.fileName, index.fileName]), create('label-replayed', label), create('index', index), finish('两份文件已交付。'),
    ]);
    expect(attemptedNames().sort()).toEqual([label.fileName, index.fileName].sort());
    await expectVisibleFiles(assistant, [label, index]);
    expect(assistant.status).toBe('completed');
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('respects the local write limit with limit + %i distinct submissions', async overflow => {
    // Use the configured budget only to choose boundary inputs. Neither the writer nor the oracle
    // calls the admission/ledger logic, or assumes which particular file is skipped.
    const count = MAX_LOCAL_FILE_OUTPUTS + overflow;
    const reports = Array.from({ length: count }, (_, i) => file(`样方-${i + 1}.txt`, 'txt', `样方编号：${i + 1}`));
    const assistant = await send(`给苗圃的 ${count} 块样方各生成一个独立的 TXT 记录文件，不能合并。`,
      [...reports.map((item, i) => create(`plot-${i}`, item)), finish(falseClaim)]);
    const attempted = attemptedNames();
    expect(attempted).toHaveLength(MAX_LOCAL_FILE_OUTPUTS);
    const retained = reports.filter(item => attempted.includes(item.fileName));
    expect(attempted.sort()).toEqual(retained.map(item => item.fileName).sort());
    await expectVisibleFiles(assistant, retained);
    expect(provider).toHaveBeenCalledTimes(1);
    if (overflow) {
      const missing = reports.filter(item => !attempted.includes(item.fileName)).map(item => item.fileName);
      expect(missing).toHaveLength(overflow);
      expectPartial(assistant, missing);
    } else {
      expect(assistant.status).toBe('completed');
    }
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
      { content: '', toolCalls: [create('try-again', labels), finish(falseClaim)] },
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
      { content: '', toolCalls: [create('correction', corrected), finish('The corrected report is ready.')] },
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
      { content: '', toolCalls: [create('list', list)] },
      { content: answer, toolCalls: [] },
    ]);
    expect(provider).toHaveBeenCalledTimes(3);
    const transcripts = provider.mock.calls.map(([request]) =>
      request.messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id, JSON.parse(String(m.content)).files[0].name]));
    expect(transcripts).toEqual([[], [['note', note.fileName]], [['note', note.fileName], ['list', list.fileName]]]);
    expect(assistant.status).toBe('completed');
    expect(assistant.content).toBe(answer);
    await expectVisibleFiles(assistant, [note, list]);
  });
});
