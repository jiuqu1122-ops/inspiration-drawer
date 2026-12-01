import { describe, expect, it, vi } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import {
  admitLocalFile, assessFileDelivery, deliverySchema, FileOutputConflict, isLocalFileWriter,
} from './chatDeliveryLedger';

const writer = 'create_file';
const psd = 'create_layered_psd';
type Args = Record<string, unknown>;

// One synthetic native receipt, never a receipt for the entire task. actualName is independent
// of the requested name so that a successful write can still leave the requested target missing.
function written(id: string, args: Args, actualName: string, toolName = writer): ChatToolCall {
  return {
    id, toolName, messageId: 'reply', createdAt: 1, status: 'completed', argumentsJson: JSON.stringify(args),
    resultJson: JSON.stringify({ files: [{ id, name: actualName, path: `/fixture/${id}/${actualName}` }] }),
  };
}
it('allows a corrected presentation after distinct pre-write slide validation errors', () => {
  const args = { fileName: 'study.pptx', format: 'pptx', presentation: { title: 'fixed' } };
  const failures = ['Slide 3 takeaway exceeds its space', 'Error: PPT 第 1 页 canvas 标题缺失'].map((error, i) => ({
    ...written(String(i), { ...args, presentation: { title: String(i) } }, 'study.pptx'),
    status: 'error' as const, resultJson: JSON.stringify({ error }),
  }));
  expect(admitLocalFile(writer, args, failures)).toBeUndefined();
  expect(() => admitLocalFile(writer, { ...args, presentation: { title: '0' } }, failures)).toThrow('上限');
  expect(() => admitLocalFile(writer, args, [...failures, ...failures])).toThrow('上限');
  expect(() => admitLocalFile(writer, args, [failures[0], { ...failures[1], resultJson: '{"error":"write interrupted"}' }])).toThrow('上限');
});
const definition = (name: string) => ({ function: { name, description: 'fixture', parameters: {
  type: 'object', properties: { fileName: { type: 'string' } }, required: ['fileName'],
} } });

// Only the price lookup used by the PSD approval guard is stubbed. No hook, model, IPC or billing.
vi.mock('../../canvas/layers/canvasLayerApi', () => ({
  getLayerCatalog: async () => ({ split: [{ creditsPerRequest: '7' }], edit: [] }),
}));

describe('local file replay identity', () => {
  it('reuses the original receipt when keys move inside a sheet and a formula cell', () => {
    const fileName = '线路损耗.xlsx';
    const first = { fileName, format: 'xlsx', sheets: [
      { name: '线圈', rows: [['电阻', '换算'], [30, { type: 'formula', formula: '=A2/1000' }]] },
    ] };
    const saved = written('coil-book', first, fileName);
    const replay = { fileName, format: 'xlsx', sheets: [
      { rows: [['电阻', '换算'], [30, { formula: '=A2/1000', type: 'formula' }]], name: '线圈' },
    ] };
    expect(admitLocalFile(writer, replay, [saved])?.id).toBe(saved.id);
  });

  it('treats reordering rows of the same nested array as a content conflict', () => {
    const fileName = '剪接次序.xlsx';
    const sheet = { name: '镜头', rows: [['编号', '镜头'], [1, '远景'], [2, '特写']] };
    const args = { fileName, format: 'xlsx', sheets: [sheet] };
    const saved = written('cut-list', args, fileName);
    const [header, wide, close] = sheet.rows;
    expect(() => admitLocalFile(writer, { ...args, sheets: [{ ...sheet, rows: [header, close, wide] }] }, [saved]))
      .toThrow(FileOutputConflict);
  });

  it('ignores only the orchestration manifest, preserving the source text and both input records', () => {
    const fileName = '工序示例.json';
    const content = '{\r\n  "deliveryPlan": ["校验", "封装"]\r\n}\r\n';
    const missing = '操作说明.txt';
    const original = { fileName, format: 'json', content, deliveryPlan: [missing, fileName] };
    const saved = written('procedure', original, fileName);
    const replay = { ...original, deliveryPlan: [fileName, missing, '复核备注.txt'] };
    const before = JSON.stringify(replay);
    expect(admitLocalFile(writer, replay, [saved])?.id).toBe(saved.id);
    expect(assessFileDelivery([saved]).missing).toEqual([missing]);
    expect(JSON.stringify(replay)).toBe(before);
    expect(saved.argumentsJson).toBe(JSON.stringify(original));
    // A change inside the JSON file itself is not a change to orchestration metadata.
    expect(() => admitLocalFile(writer, { ...replay, content: content.replace('封装', '复核') }, [saved]))
      .toThrow(FileOutputConflict);
  });

  it('adds the optional manifest without mutating the source tool definition', () => {
    const source = definition(writer);
    const before = structuredClone(source);
    const offered = deliverySchema(source).function.parameters;
    expect(offered.properties).toMatchObject({ deliveryPlan: { type: 'array', items: { type: 'string' } } });
    expect(offered.required).not.toContain('deliveryPlan');
    expect(source).toEqual(before);
  });
});

describe('what was actually delivered', () => {
  it('reports an explicit numeric shortfall without inventing names or double-counting a receipt', () => {
    const args = { fileName: '卸货班次.csv', format: 'csv', content: '班次,月台\n晚班,B' };
    const saved = written('dock-table', args, args.fileName);
    const observedAgain = { ...saved, id: 'repeat-receipt' };
    expect(assessFileDelivery([saved, observedAgain], '请交付三份独立文件，库管、场记和司机各一份。'))
      .toMatchObject({ count: 1, shortfall: 2, missing: [] });
  });

  it.each([
    '使用零点.csv、回波.csv 和标尺.json 作为输入，中间缓存是拼接表.xlsx。',
    '上游仪器会生成三份文件作为中间输入：零点.csv、回波.csv 和标尺.json。',
  ])('does not infer final deliverables from intermediate inputs without a plan: %s', inputs => {
    const args = { fileName: '偏差说明.txt', format: 'txt', content: '中间表仅用于核对。' };
    const saved = written('calibration', args, args.fileName);
    expect(assessFileDelivery([saved], `${inputs}我只需要最后的${args.fileName}。`))
      .toMatchObject({ count: 1, shortfall: 0, missing: [] });
  });

  it('keeps an actual differently named file without crediting it to the requested target, even without a manifest', () => {
    const target = '收录索引.csv';
    const actual = '待核附录.csv';
    const args = { fileName: target, format: 'csv', content: '卷,页\n乙,9' };
    const wrong = written('appendix', args, actual);
    expect(assessFileDelivery([wrong], '请交付 1 份文件。')).toMatchObject({ count: 1, missing: [target] });
    const right = written('index', args, target);
    expect(assessFileDelivery([wrong, right])).toMatchObject({ count: 2, missing: [] });
  });

  it('reuses a receipt for the requested name, not an earlier receipt for a different actual file', () => {
    const args = { fileName: '最终字幕.txt', format: 'txt', content: '片尾鸣谢' };
    const wrong = written('outtake', args, '粗剪字幕.txt');
    const right = written('final-cut', args, args.fileName);
    expect(admitLocalFile(writer, args, [wrong, right])?.id).toBe(right.id);
  });
});

describe('paid PSD is accounted for, never authorized by the ledger', () => {
  it('leaves the PSD missing until a real receipt exists and still requires approval for a replay', async () => {
    const { routeChatToolCall } = await import('../tools/chatToolRouter');
    const paidArgs = { fileName: '候鸟海报.psd', sourceId: 'poster', prompt: '把候鸟与背景分为两层。' };
    const note = { fileName: '印刷备注.txt', format: 'txt', content: '保留出血。' };
    const plan = [paidArgs.fileName, note.fileName];
    const local = written('press-note', { ...note, deliveryPlan: plan }, note.fileName);
    expect(assessFileDelivery([local])).toMatchObject({ count: 1, missing: [paidArgs.fileName] });
    const paid = written('previous-split', paidArgs, paidArgs.fileName, psd);
    const history = [local, paid];
    expect(assessFileDelivery(history)).toMatchObject({ count: 2, missing: [] });

    const replay = { ...paidArgs, deliveryPlan: plan };
    expect(isLocalFileWriter(psd)).toBe(false);
    expect(deliverySchema(definition(psd)).function.parameters.properties).not.toHaveProperty('deliveryPlan');
    expect(admitLocalFile(psd, replay, history)).toBeUndefined(); // No local reuse; undefined is not approval.
    const execute = vi.fn();
    const userText = '请拆分候鸟海报，另交一份印刷备注。';
    const outcome = await routeChatToolCall({ name: psd, args: replay, approvalMode: 'auto', executor: execute, context: {
      userText, executionSource: 'desktop', conversationId: 'press', messageId: 'retry', toolCallId: 'new-split', recentMessages: [
        { id: 'user', role: 'user', content: userText, conversationId: 'press', status: 'completed', createdAt: 0, toolCalls: [],
          attachments: [{ id: 'poster', messageId: 'user', type: 'image', path: '/fixture/poster.png', createdAt: 0 }] },
        { id: 'reply', role: 'assistant', content: '', conversationId: 'press', status: 'completed', createdAt: 1, attachments: [], toolCalls: history },
      ],
    } });
    expect(outcome.requiresApproval).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });
});
