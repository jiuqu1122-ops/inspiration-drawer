import { describe, expect, it, vi } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import {
  admitLocalFile, assessFileDelivery, deliveredFiles, deliverySchema, fileHasReceipt, FileOutputConflict, isLocalFileWriter, presentDeliveryState,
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

// Only the PSD quote lookup is stubbed. No hook, model, IPC or billing.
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

describe('receipt-backed delivery', () => {
  const rejected = '请求未完成：Office requires a regular file inside the bound project or this conversation’s deliverables.';
  function present(id: string, paths: string[], result: Args, status: ChatToolCall['status'] = 'completed'): ChatToolCall {
    return { ...written(id, { files: paths.map(path => ({ path })) }, 'unused', 'present'), status,
      resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'present', ...result }) };
  }
  const scene = { sourcePath: 'C:\\Project\\Models\\Scene.blend', name: 'Scene.blend', path: '/saved/scene.blend' };
  const image = { sourcePath: 'C:/Project/View.png', name: 'View.png', path: '/saved/view.png' };

  it('checks the eighth file and clears the missing receipt only after its own retry', () => {
    const paths = Array.from({ length: 8 }, (_, index) => 'file-' + (index + 1) + '.pdf');
    const files = paths.map(name => ({ name, sourcePath: name, path: '/saved/' + name }));
    const partial = present('partial', paths, { partial: true, unavailableInputs: [paths[7]], files: files.slice(0, 7) });
    expect(assessFileDelivery([partial])).toMatchObject({ count: 7, missing: [paths[7]] });
    expect(presentDeliveryState([partial]).repairInputs).toEqual([paths[7]]);
    const retry = present('last', [paths[7]], { files: [files[7]] });
    expect(assessFileDelivery([partial, retry])).toMatchObject({ count: 8, missing: [] });
    expect(assessFileDelivery([present('all', paths, { files })])).toMatchObject({ count: 8, missing: [] });
  });

  it('clears only matching failed paths through later confirmed batches', () => {
    const calls = [present('first', ['./Models/Scene.blend', image.sourcePath], { error: rejected }, 'error')];
    calls.push(present('unrelated', ['Other/Scene.blend'], { files: [{ ...scene, sourcePath: 'C:/Other/Scene.blend', path: '/other/scene.blend' }] }));
    expect(assessFileDelivery(calls).missing).toEqual(['Scene.blend', 'View.png']);
    calls.push(present('retry', ['models\\./scene.BLEND'], { files: [scene] }));
    const state = presentDeliveryState(calls);
    expect(state.repairInputs).toEqual([image.sourcePath]);
    expect(state.repaired('first')).toBe(false);
    calls.push(present('last', ['c:\\PROJECT\\View.png'], { files: [image] }));
    expect(assessFileDelivery(calls)).toMatchObject({ missing: [], count: 3 });
    expect(presentDeliveryState(calls).repaired('first')).toBe(true);
    expect(presentDeliveryState(calls).repaired('retry')).toBe(false);
  });

  it('repairs only the omitted inputs of a confirmed partial delivery, even for duplicate basenames', () => {
    const paths = ['Models/Scene.blend', 'Other/Scene.blend'];
    const partial = present('part', paths, { partial: true, unavailableInputs: [paths[1], 'undeclared.png'], files: [scene] });
    expect(assessFileDelivery([partial])).toMatchObject({ count: 1, missing: ['Scene.blend'] });
    expect(presentDeliveryState([partial]).repairInputs).toEqual([paths[1]]);
    const later = present('last', [paths[1]], { files: [{ name: scene.name, path: '/saved/other/scene.blend' }] });
    expect(presentDeliveryState([partial, later]).repaired('part')).toBe(true);
    expect(assessFileDelivery([partial, later], '交付两份独立文件')).toMatchObject({ count: 2, shortfall: 0, missing: [] });
  });

  it('never counts multiple snapshots of one source or a shared snapshot as two deliveries', () => {
    const saved = present('first', [scene.sourcePath], { files: [scene] });
    const duplicate = present('duplicate', ['Models/Scene.blend'], { files: [{ ...scene, path: '/copy/scene.blend' }] });
    expect(assessFileDelivery([saved, duplicate], '交付两份独立文件')).toMatchObject({ count: 1, shortfall: 1, missing: [] });
    const legacy = { files: [{ name: scene.name, path: scene.path }] };
    const first = present('a', ['a/Scene.blend'], legacy);
    const replay = present('b', ['b/Scene.blend'], legacy);
    expect(assessFileDelivery([first, replay])).toMatchObject({ count: 1, missing: [scene.name] });
  });

  it('does not repair or certify an ambiguous, mismatched, foreign or uncertain receipt', () => {
    const paths = [scene.sourcePath];
    const failed = present('failed', paths, { error: rejected }, 'error');
    for (const receipt of [
      present('wrong', paths, { files: [{ ...scene, sourcePath: 'C:/Other/Scene.blend' }] }),
      present('name', paths, { files: [{ ...scene, name: 'wrong.blend' }] }),
      present('foreign', paths, { files: [scene], source: 'external' }),
      present('ambiguous', [...paths, 'Other/Scene.blend'], { files: [{ name: scene.name, path: scene.path }] }),
      present('link', paths, { files: [{ ...scene, path: 'https://example.org/scene.blend' }] }),
      present('unknown', paths, { files: [scene], outcomeUnknown: true }),
      present('cancel', paths, { error: rejected }, 'cancelled'),
      present('unexecuted', paths, { error: rejected, dispatched: false }, 'error'),
      present('timeout', paths, { error: rejected, timedOut: true }, 'error'),
      present('other', paths, { error: 'permission denied' }, 'error'),
    ]) {
      expect(presentDeliveryState([receipt]).repairInputs).toEqual([]);
      expect(presentDeliveryState([failed, receipt]).repaired('failed')).toBe(false);
      expect(assessFileDelivery([failed, receipt]).count).toBe(0);
    }
  });

  it('counts published video, Office files and verified Rhino exports, excluding previews and failed writes', () => {
    const video = { ...written('vid', { operation: 'publish', path: 'out.mp4' }, 'out.mp4', 'local_video'),
      resultJson: JSON.stringify({ source: 'local-render', media: [{ type: 'video', path: 'C:\\out.mp4' }] }) };
    const office = ['document_convert', 'document_recalculate', 'office_convert', 'office_recalculate', 'office_render', 'document_render']
      .map(tool => written(tool, {}, tool + '.pdf', tool));
    expect(assessFileDelivery([{ ...office[0], status: 'error' }, office[0]])).toMatchObject({ count: 1, missing: [] });
    const live = written('rhino', { fileName: 'part.3dm' }, 'part.3dm', 'rhino_live_document_export');
    const verified = { ...live, resultJson: JSON.stringify({ ...JSON.parse(live.resultJson!), readback: { verified: true } }) };
    expect(fileHasReceipt(live)).toBe(false);
    expect(assessFileDelivery([video, ...office, live])).toMatchObject({ count: 5, missing: ['part.3dm'] });
    expect(assessFileDelivery([video, ...office, verified])).toMatchObject({ count: 6, missing: [] });
    for (const failure of [{ success: false }, { outcomeUnknown: true }, { aborted: true }, { exitCode: 1 }]) {
      expect(fileHasReceipt({ ...verified, resultJson: JSON.stringify({ ...JSON.parse(verified.resultJson), ...failure }) })).toBe(false);
    }
  });
});

describe('native verification repairs', () => {
  const snapshot = (id: string, name = 'report.pdf', replacesFileId?: string) =>
    ({ id, name, path: '/saved/' + id + '/' + name, sourcePath: '/project/' + id + '/' + name, replacesFileId });
  const receipt = (toolName: string, id: string, files: ReturnType<typeof snapshot>[], extra: Args = {}): ChatToolCall =>
    ({ ...written(id, { files: files.map(f => ({ path: f.sourcePath })) }, 'unused', toolName),
      resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: toolName, files, ...extra }) });

  it.each(['present', 'document_convert', 'document_recalculate'])('retires only explicitly repaired %s snapshots', tool => {
    const calls = [
      receipt(tool, 'start', [snapshot('first'), snapshot('sibling', 'notes.txt')]),
      receipt(tool, 'version', [snapshot('unrelated')]),
      receipt(tool, 'repair', [snapshot('second', 'revised.pdf', 'first')]),
      receipt(tool, 'verified', [snapshot('third', 'final.pdf', 'second')]),
    ];
    const before = structuredClone(calls);
    expect(deliveredFiles(calls).map(f => f.id)).toEqual(['sibling', 'unrelated', 'third']);
    expect(assessFileDelivery(calls, '交付四份独立文件')).toMatchObject({ count: 3, missing: [], shortfall: 1 });
    expect(calls).toEqual(before);
    expect(deliveredFiles([calls[0]]).map(f => f.id)).toEqual(['first', 'sibling']);
  });

  it('ignores unconfirmed replacements and unrelated tools, messages or IDs', () => {
    const original = receipt('document_convert', 'initial', [snapshot('old')]);
    const files = [snapshot('new', 'revised.pdf', 'old')];
    const repair = receipt('document_convert', 'repair', files);
    for (const other of [
      receipt('document_convert', 'unknown', files, { outcomeUnknown: true }),
      receipt('document_convert', 'foreign', files, { source: 'plugin' }),
      receipt('document_convert', 'mismatch', files, { nativeTool: 'present' }),
      receipt('document_convert', 'wrong', [snapshot('new', 'revised.pdf', 'not-old')]),
      receipt('present', 'different', files),
      { ...repair, status: 'error' as const }, { ...repair, messageId: 'another' },
    ]) {
      const calls = [original, other];
      expect(deliveredFiles(calls).map(f => f.id)).toContain('old');
      expect(assessFileDelivery(calls).count).toBe(1 + assessFileDelivery([other]).count);
    }
    expect(deliveredFiles([repair, original]).map(f => f.id)).toEqual(['new', 'old']);
  });
});

describe('paid PSD is accounted for, never authorized by the ledger', () => {
  it('leaves the PSD missing until a real receipt exists and never treats an old receipt as a new execution', async () => {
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
    const outcome = await routeChatToolCall({ name: psd, args: replay, workspacePermission: 'workspace', approvalMode: 'auto', executor: execute, context: {
      userText, executionSource: 'desktop', conversationId: 'press', messageId: 'retry', toolCallId: 'new-split', recentMessages: [
        { id: 'user', role: 'user', content: userText, conversationId: 'press', status: 'completed', createdAt: 0, toolCalls: [],
          attachments: [{ id: 'poster', messageId: 'user', type: 'image', path: '/fixture/poster.png', createdAt: 0 }] },
        { id: 'reply', role: 'assistant', content: '', conversationId: 'press', status: 'completed', createdAt: 1, attachments: [], toolCalls: history },
      ],
    } });
    expect(outcome.requiresApproval).toBe(false);
    expect(execute).toHaveBeenCalledExactlyOnceWith(psd, replay, expect.objectContaining({
      approvedLayeredPsd: expect.objectContaining({ sourceId: 'poster', offer: { creditsPerRequest: '7' } }),
    }));
  });
});
