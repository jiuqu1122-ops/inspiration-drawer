import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatConversation } from '../model/chatTypes';
import { copyChatSessionText, exportChatSessionText, searchChatSessionHistory } from './chatSessionHistory';

const native = vi.hoisted(() => ({ invoke: vi.fn(), save: vi.fn(), writeFile: vi.fn(), writeText: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: native.save }));
vi.mock('@tauri-apps/plugin-fs', () => ({ writeFile: native.writeFile }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: native.writeText }));
const selected: ChatConversation = { id: '原始-42', title: '新对话', firstUserMessage: '工艺确认', model: 'unused',
  createdAt: 0, updatedAt: 1, archived: false };
const transcript = { conversationId: selected.id, title: selected.title, messages: [
  { id: 'm-1', role: 'user', text: '工艺确认', status: 'completed' },
  { id: 'm-2', role: 'assistant', text: '  第一行\n第二行', status: 'cancelled' },
] };
const search = (term: string, ids: string[], signal = new AbortController().signal) => searchChatSessionHistory(term, ids, signal);

beforeEach(() => { vi.resetAllMocks(); });

describe('Workbench history uses only the user-selected local operations', () => {
  it('sends only one candidate ID and the literal per call, with bounded concurrent reads', async () => {
    let running = 0, peak = 0;
    native.invoke.mockImplementation(async (_command, { conversationId }) => {
      peak = Math.max(peak, ++running);
      await Promise.resolve(); running--;
      return { matched: conversationId === selected.id };
    });
    const ids = [selected.id, '2', '3', '4', '5', '6', selected.id];
    expect(await search('  [样式]  ', ids)).toEqual(new Set([selected.id]));
    expect(native.invoke.mock.calls).toEqual([...new Set(ids)].map(conversationId => [
      'desktop_harness_capability', { conversationId, request: { operation: 'session_history_search', query: '[样式]' } },
    ]));
    expect(peak).toBeLessThanOrEqual(4);
    expect(await search('  ', ids)).toEqual(new Set());
    await expect(search('字'.repeat(129), ids)).rejects.toThrow(/128/);
    expect(native.invoke).toHaveBeenCalledTimes(6);
  });

  it('stops queuing old queries after dismissal and rejects invalid replies instead of reporting no hits', async () => {
    let finish!: (value: { matched: boolean }) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    native.invoke.mockReturnValue(pending);
    const controller = new AbortController();
    const result = search('旧搜索', ['1', '2', '3', '4', '5', '6'], controller.signal);
    controller.abort(); finish({ matched: true });
    await expect(result).rejects.toThrow();
    expect(native.invoke).toHaveBeenCalledTimes(4);
    native.invoke.mockResolvedValue({});
    await expect(search('新搜索', ['1'])).rejects.toThrow(/无效结果/);
  });

  it('copies only projected text; exports the same ordered text with the original IDs', async () => {
    native.invoke.mockResolvedValue(transcript); native.save.mockResolvedValue('chosen.txt');
    await copyChatSessionText(selected.id);
    await exportChatSessionText(selected);
    expect(native.writeText).toHaveBeenCalledWith('工艺确认\n\n你\n工艺确认\n\n助手（已停止）\n  第一行\n第二行');
    expect(native.invoke.mock.calls).toEqual(Array(2).fill(['desktop_harness_capability', {
      conversationId: selected.id, request: { operation: 'session_project_transcript' },
    }]));
    expect(native.save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '工艺确认-对话正文.txt' }));
    const [path, bytes] = native.writeFile.mock.calls[0];
    expect(path).toBe('chosen.txt');
    expect(new TextDecoder().decode(bytes)).toBe('工艺确认\n会话 ID：原始-42\n\n你 · m-1\n工艺确认\n\n助手（已停止） · m-2\n  第一行\n第二行');
  });

  it('does not fetch on save cancellation or overwrite files/clipboard after a wrong ID or oversized projection', async () => {
    native.save.mockResolvedValueOnce(null);
    await exportChatSessionText(selected);
    expect(native.invoke).not.toHaveBeenCalled();
    native.invoke.mockResolvedValueOnce({ ...transcript, conversationId: 'another' });
    await expect(copyChatSessionText(selected.id)).rejects.toThrow(/所选历史/);
    native.invoke.mockResolvedValueOnce({ ...transcript, messages: [{ ...transcript.messages[0], role: 'tool' }] });
    await expect(copyChatSessionText(selected.id)).rejects.toThrow(/格式无效/);
    native.save.mockResolvedValue('already-exists.txt');
    native.invoke.mockRejectedValueOnce(new Error('请用完整会话日志'));
    await expect(exportChatSessionText(selected)).rejects.toThrow(/完整会话日志/);
    expect(native.writeFile).not.toHaveBeenCalled(); expect(native.writeText).not.toHaveBeenCalled();
  });
});
