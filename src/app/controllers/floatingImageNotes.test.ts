import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { BufferItem, FloatingNoteSnapshot } from '../../types';
import {
  floatingNoteStorageKey, readFloatingNoteSnapshot, readOpenFloatingNoteLabels, writeOpenFloatingNoteLabels,
} from '../../features/floatingNotes';
import { createFloatingNoteImpl, focusFloatingNoteImpl } from './appLifecycleActions';

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => 'asset://' + path, invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ cursorPosition: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

const pasted = (id: string): BufferItem => ({
  id, type: 'image', name: '粘贴图 11:00.png', content: '图片', createdAt: 1,
  url: 'data:image/png;base64,' + 'AAAA'.repeat(16384),
});
const context = () => ({
  FLOATING_NOTE_CREATE_LOCK_STORAGE_PREFIX: 'drawer_floating_note_create_lock_' as const,
  emitFloatingNoteUpdated: vi.fn(async () => {}),
  focusFloatingNote: vi.fn(async () => {}),
  refreshNoteManager: vi.fn(), showToast: vi.fn(),
});
const native = vi.mocked(invoke);
const store = new Map<string, string>();
let quota = 4096;
beforeEach(() => {
  quota = 4096;
  store.clear();
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => store.delete(key),
    setItem: (key: string, value: string) => {
      const others = [...store.entries()].reduce((n, [k, v]) => k === key ? n : n + v.length, 0);
      if (value.length + others > quota) throw new DOMException('storage full', 'QuotaExceededError');
      store.set(key, value);
    },
  });
  vi.stubGlobal('Image', class {
    naturalWidth = 800;
    naturalHeight = 400;
    onload?: () => void;
    set src(_value: string) { this.onload?.(); }
  });
  native.mockReset().mockImplementation(async command => command === 'save_dropped_file' ? 'C:/uploads/image.png' : undefined);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('pinning an image from the drawer', () => {
  it('opens a pasted image under a small quota without copying image bytes into storage or events', async () => {
    const ui = context();
    const item = pasted('paste');
    const result = await createFloatingNoteImpl(ui, item, { topmost: true });
    expect(result?.noteLabel).toBe('note_1');
    expect(native).toHaveBeenCalledWith('show_note_window', expect.objectContaining({ label: 'note_1', topmost: true }));
    expect(readFloatingNoteSnapshot('note_1')).toMatchObject({ itemId: 'paste', path: 'C:/uploads/image.png' });
    expect([...store.values()].join('')).not.toContain('base64');
    expect(JSON.stringify(ui.emitFloatingNoteUpdated.mock.calls)).not.toContain('base64');
    expect(item.url).toContain('base64');
  });

  it('does not let two overlapping size probes claim the same window', async () => {
    const ui = context();
    const pin = (id: string) => createFloatingNoteImpl(ui, { ...pasted(id), url: undefined, path: id + '.png' });
    const notes = await Promise.all([pin('one'), pin('two')]);
    expect(new Set(notes.map(note => note?.noteLabel)).size).toBe(2);
    expect(readOpenFloatingNoteLabels().map(label => readFloatingNoteSnapshot(label)?.itemId).sort()).toEqual(['one', 'two']);
  });

  it('stores a small inline fallback as a reference too, and keeps the original path', async () => {
    const ui = context();
    const item = { ...pasted('small'), path: 'C:/original.png', url: undefined, thumbnail: 'data:image/png;base64,AAAA' };
    const result = await createFloatingNoteImpl(ui, item);
    expect(result?.snapshot).toMatchObject({ path: item.path, thumbnail: 'asset://C:/uploads/image.png' });
    expect(JSON.stringify(ui.emitFloatingNoteUpdated.mock.calls)).not.toContain('base64');
  });

  it('does not create a second saved slot or report success after failure to re-pin', async () => {
    const ui = context();
    const saved = { ...pasted('same'), url: undefined, itemId: 'same', path: 'saved.png', topmost: false };
    writeOpenFloatingNoteLabels(['note_1']);
    store.set(floatingNoteStorageKey('note_1'), JSON.stringify(saved));
    native.mockRejectedValueOnce(new Error('window failed'));
    expect(await createFloatingNoteImpl(ui, saved, { topmost: true })).toBeNull();
    expect(readFloatingNoteSnapshot('note_1')).toEqual(JSON.parse(JSON.stringify(saved)));
    expect(readOpenFloatingNoteLabels()).toEqual(['note_1']);
    expect(ui.emitFloatingNoteUpdated).not.toHaveBeenCalled();
  });

  it('reopens a legacy inline image and keeps its zoom and size', async () => {
    const ui = context();
    const saved: FloatingNoteSnapshot = { ...pasted('old'), itemId: 'old', zoom: 2, width: 123, height: 87, topmost: false };
    store.set(floatingNoteStorageKey('note_1'), JSON.stringify(saved));
    store.set('drawer_open_floating_notes', '["note_1"]');
    await focusFloatingNoteImpl(ui, 'note_1', saved);
    expect(readFloatingNoteSnapshot('note_1')).toMatchObject({ path: 'C:/uploads/image.png', zoom: 2, width: 123, height: 87 });
    expect(native).toHaveBeenCalledWith('show_note_window', expect.objectContaining({ topmost: false }));
  });

  it.each(['url', 'thumbnail'])('preserves the only saved %s when a local path is stale and migration fails', async field => {
    const ui = context();
    const saved = { ...pasted('old'), url: undefined, path: 'moved.png', itemId: 'old', [field]: pasted('old').url };
    const raw = JSON.stringify(saved);
    store.set('drawer_open_floating_notes', '["note_1"]');
    store.set(floatingNoteStorageKey('note_1'), raw);
    native.mockRejectedValueOnce(new Error('disk full'));
    await focusFloatingNoteImpl(ui, 'note_1');
    expect(store.get(floatingNoteStorageKey('note_1'))).toBe(raw);
    expect(ui.showToast).toHaveBeenCalledWith(expect.stringContaining('磁盘空间'));
    expect(ui.emitFloatingNoteUpdated).not.toHaveBeenCalled();
  });

  it('keeps a usable copy of an image migrated from content alongside an old path', async () => {
    const saved = { ...pasted('old'), url: undefined, path: 'moved.png', itemId: 'old', content: pasted('old').url };
    store.set(floatingNoteStorageKey('note_1'), JSON.stringify(saved));
    await focusFloatingNoteImpl(context(), 'note_1');
    expect(readFloatingNoteSnapshot('note_1')).toMatchObject({ path: 'moved.png', url: 'asset://C:/uploads/image.png' });
  });

  it('retains local and preview sources when a temporary blob has expired', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('expired')));
    const saved = { ...pasted('old'), url: 'blob:expired', path: 'saved.png', itemId: 'old', thumbnail: pasted('thumb').url };
    store.set(floatingNoteStorageKey('note_1'), JSON.stringify(saved));
    await focusFloatingNoteImpl(context(), 'note_1');
    expect(readFloatingNoteSnapshot('note_1')).toMatchObject({ path: 'saved.png', thumbnail: 'asset://C:/uploads/image.png' });
    expect(readFloatingNoteSnapshot('note_1')?.url).toBeUndefined();
  });

  it('recovers space from a previously saved note without deleting it or duplicating the new note', async () => {
    const old = { ...pasted('old'), itemId: 'old', topmost: false, width: 200 };
    store.set('drawer_open_floating_notes', '["note_1"]');
    store.set(floatingNoteStorageKey('note_1'), JSON.stringify(old));
    quota = [...store.values()].join('').length + 8;
    const result = await createFloatingNoteImpl(context(), { ...pasted('new'), path: 'new.png', url: undefined });
    expect(result?.noteLabel).toBe('note_2');
    expect(readOpenFloatingNoteLabels()).toEqual(['note_1', 'note_2']);
    expect(readFloatingNoteSnapshot('note_1')).toMatchObject({ width: 200, itemId: 'old', path: 'C:/uploads/image.png' });
    expect(readFloatingNoteSnapshot('note_2')?.path).toBe('new.png');
    expect([...store.values()].join('')).not.toContain('base64');
  });

  it('re-pins the same item with its current image path and the requested topmost state', async () => {
    const saved = { ...pasted('old'), url: 'https://expired.test', itemId: 'old', width: 300, topmost: false };
    store.set('drawer_open_floating_notes', '["note_2"]');
    store.set(floatingNoteStorageKey('note_2'), JSON.stringify(saved));
    const result = await createFloatingNoteImpl(context(), { ...pasted('old'), url: undefined, path: 'local.png' }, { topmost: true });
    expect(result?.noteLabel).toBe('note_2');
    expect(readFloatingNoteSnapshot('note_2')).toMatchObject({ width: 300, path: 'local.png', topmost: true });
    expect(native).toHaveBeenCalledExactlyOnceWith('show_note_window', expect.objectContaining({ label: 'note_2', topmost: true }));
  });

  it('does not wait forever for an image size, or lose a thumbnail-only image', async () => {
    vi.stubGlobal('Image', class {});
    const operation = createFloatingNoteImpl(context(), { ...pasted('thumb'), url: undefined, thumbnail: pasted('thumb').url });
    await vi.advanceTimersByTimeAsync(1500);
    const result = await operation;
    expect(result?.snapshot.path).toBe('C:/uploads/image.png');
    expect(result?.snapshot.width).toBeGreaterThan(0);
  });

  it('keeps saved notes when file storage fails, and never hides a different window', async () => {
    const ui = context();
    native.mockRejectedValueOnce(new Error('disk full'));
    const result = await createFloatingNoteImpl(ui, pasted('error'));
    expect(result).toBeNull();
    expect(readOpenFloatingNoteLabels()).toEqual([]);
    expect(native.mock.calls.map(([command]) => command)).toEqual(['save_dropped_file']);
    expect(ui.showToast).toHaveBeenCalledWith(expect.stringContaining('磁盘空间'));
  });

  it('does not report success when even a file reference cannot be persisted', async () => {
    const ui = context();
    quota = 1;
    expect(await createFloatingNoteImpl(ui, pasted('full'))).toBeNull();
    expect(native).not.toHaveBeenCalledWith('show_note_window', expect.anything());
    expect(readFloatingNoteSnapshot('note_1')).toBeNull();
    expect(ui.showToast).toHaveBeenCalledWith(expect.stringContaining('存储空间不足'));
  });

  it('leaves all eight saved slots intact when at the limit', async () => {
    const labels = Array.from({ length: 8 }, (_, i) => 'note_' + (i + 1));
    writeOpenFloatingNoteLabels(labels);
    for (const label of labels) store.set(floatingNoteStorageKey(label), JSON.stringify({ type: 'text', itemId: label }));
    const ui = context();
    expect(await createFloatingNoteImpl(ui, pasted('ninth'))).toBeNull();
    expect(native).not.toHaveBeenCalled();
    expect(readOpenFloatingNoteLabels()).toEqual(labels);
    expect(ui.showToast).toHaveBeenCalledWith(expect.stringContaining('8 个'));
  });

  it('rolls back only the failed new window when the native command rejects', async () => {
    const ui = context();
    writeOpenFloatingNoteLabels(['note_1']);
    store.set(floatingNoteStorageKey('note_1'), JSON.stringify({ itemId: 'saved', type: 'text' }));
    native.mockRejectedValueOnce(new Error('window failed'));
    const result = await createFloatingNoteImpl(ui, { ...pasted('err'), url: undefined, path: 'err.png' });
    expect(result).toBeNull();
    expect(readFloatingNoteSnapshot('note_1')?.itemId).toBe('saved');
    expect(readOpenFloatingNoteLabels()).toEqual(['note_1']);
    expect(readFloatingNoteSnapshot('note_2')).toBeNull();
    expect(ui.showToast).not.toHaveBeenCalledWith('已打开桌面便签');
  });
});
