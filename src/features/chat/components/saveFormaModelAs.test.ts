import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getGeneratedFilesFromToolCall, type ChatToolCall } from '../model/chatTypes';
import { formaExportFormats, formaExportRevision, saveFormaModelAs } from './saveFormaModelAs';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
beforeEach(() => vi.resetAllMocks());

const file = { id: 'plate-r2', name: '安装板.v2.GLB', format: 'glb', path: 'C:/fixture/r2/scene.glb' };
const target = { conversationId: 'original-chat', modelId: 'plate', revision: 2 };
function attachment(meta: object, fileMeta: object = {}, toolName = 'create_forma_model') {
  const call: ChatToolCall = { id: 'build', messageId: 'reply', toolName, status: 'completed', argumentsJson: '{}', createdAt: 1,
    resultJson: JSON.stringify({ ...meta, files: [{ ...file, ...fileMeta }] }) };
  return getGeneratedFilesFromToolCall(call)[0];
}

describe('Forma attachment identity', () => {
  it('uses the owning conversation and the specific revision from either generation of receipt', () => {
    const meta = { modelId: target.modelId, revision: '2' };
    for (const card of [attachment(meta), attachment({}, meta), attachment(meta, meta)]) {
      expect(formaExportRevision(card, 'original-chat')).toEqual(target);
    }
    const revised = attachment({ ...meta, revision: 3 });
    expect(formaExportRevision(revised, 'original-chat')?.revision).toBe(3);
  });

  it('keeps ordinary GLBs, incomplete cards and invalid revisions on the existing copy path', () => {
    const meta = { modelId: target.modelId, revision: 2 };
    expect(formaExportRevision(attachment(meta, meta, 'present'), 'original-chat')).toBeUndefined();
    expect(formaExportRevision(attachment(meta))).toBeUndefined();
    expect(formaExportRevision(attachment({ revision: 2 }), 'original-chat')).toBeUndefined();
    for (const revision of [undefined, '', 0, -1, 1.5, 'latest', '2e0', 2 ** 32]) {
      expect(formaExportRevision(attachment({ ...meta, revision }), 'original-chat')).toBeUndefined();
    }
  });
});

describe('Forma Save As dialog and export', () => {
  const filters = [
    ['GLB', ['glb']], ['STEP', ['step', 'stp']], ['STL', ['stl']], ['OBJ', ['obj']], ['3MF', ['3mf']],
    ['Blender', ['blend']], ['SVG 工程图', ['svg']], ['PNG', ['png']], ['Forma 源码', ['forma']],
  ] as const;

  it.each(filters)('%s opens a single matching filter and exports the card revision to the chosen path', async (name, extensions) => {
    const option = formaExportFormats.find(f => f.name === name)!;
    const destinationPath = 'D:/output/由用户重命名.' + extensions[0];
    vi.mocked(save).mockResolvedValueOnce(destinationPath);
    vi.mocked(invoke).mockResolvedValueOnce('D:/saved/result.' + extensions[0]);
    const result = await saveFormaModelAs(target, file.name, option);
    expect(save).toHaveBeenCalledExactlyOnceWith({ defaultPath: '安装板.v2.' + extensions[0], filters: [{ name, extensions }] });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_export_forma_model', { ...target, destinationPath });
    expect(result).toBe('D:/saved/result.' + extensions[0]);
  });

  const step = formaExportFormats[1];
  it('accepts the .stp alias case-insensitively and preserves the exact selected filename', async () => {
    const destinationPath = 'E:\\输出.step\\板件.StP';
    vi.mocked(save).mockResolvedValueOnce(destinationPath);
    vi.mocked(invoke).mockResolvedValueOnce(destinationPath);
    expect(await saveFormaModelAs(target, file.name, step)).toBe(destinationPath);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_export_forma_model', { ...target, destinationPath });
  });

  it.each(['E:/plate.glb', 'E:/plate.stp.png', 'E:/folder.step/plate', 'E:/plate.step.', 'E:/plate.stp ', 'E:/folder/.stp'])(
    'rejects a nonmatching final filename %s before invoking the exporter', async destinationPath => {
      vi.mocked(save).mockResolvedValueOnce(destinationPath);
      await expect(saveFormaModelAs(target, file.name, step)).rejects.toThrow('.step 或 .stp');
      expect(invoke).not.toHaveBeenCalled();
    });

  it('returns quietly on cancel and surfaces both dialog and export failures', async () => {
    vi.mocked(save).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('对话框不可用')).mockResolvedValueOnce('D:/x.step');
    vi.mocked(invoke).mockRejectedValueOnce(new Error('导出失败'));
    expect(await saveFormaModelAs(target, file.name, step)).toBeNull();
    await expect(saveFormaModelAs(target, file.name, step)).rejects.toThrow('对话框不可用');
    expect(invoke).not.toHaveBeenCalled();
    await expect(saveFormaModelAs(target, file.name, step)).rejects.toThrow('导出失败');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
