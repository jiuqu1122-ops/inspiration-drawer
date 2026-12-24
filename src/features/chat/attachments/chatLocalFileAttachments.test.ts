import { describe, expect, it, vi } from 'vitest';
import {
  assertChatLocalFileSize,
  checkChatImages,
  prepareMessageAttachments,
  MAX_CHAT_IMAGE_BYTES,
  chatLocalAttachmentName,
  createDroppedChatAttachment,
  createPendingChatAttachments,
  getChatAttachmentMimeType,
  getChatAttachmentType,
  getChatLocalFileExtension,
  CHAT_ATTACHMENT_DROP,
  CHAT_ATTACHMENT_HOVER,
  CHAT_ATTACHMENT_TARGET,
  routeChatAttachmentDrop,
  updateChatAttachmentHover,
} from './chatLocalFileAttachments';
import type { PendingChatAttachment } from '../model/chatTypes';

describe('chat local file attachments', () => {
  it('keeps dropped Markdown and ordinary JSON as files without a byte quota', () => {
    const markdown = createDroppedChatAttachment(new File(['# 设计 brief'], '设计.md', { type: 'text/markdown' }));
    expect(markdown.type).toBe('file');
    expect(markdown.droppedFile).toBeInstanceOf(File);
    expect(chatLocalAttachmentName(markdown)).toBe('设计.md');
    expect(getChatAttachmentType('/tmp/data.json')).toBe('file');
    expect(() => assertChatLocalFileSize(5 * 1024 ** 3, '设计.md')).not.toThrow();
  });
  it('counts only images and rejects the whole message at 21 instead of dropping attachments', async () => {
    const files = createPendingChatAttachments(Array.from({ length: 25 }, (_, i) => '/tmp/' + i + '.txt'));
    const images = createPendingChatAttachments(Array.from({ length: 21 }, (_, i) => '/tmp/' + i + '.png'));
    const prepare = vi.fn(async (item: PendingChatAttachment) => item);
    expect(files).toHaveLength(25);
    expect(images).toHaveLength(21);
    await expect(prepareMessageAttachments([...files, ...images], prepare)).rejects.toThrow('20 张');
    expect(prepare).not.toHaveBeenCalled();
    await expect(prepareMessageAttachments([...files, ...images.slice(1)], prepare)).resolves.toHaveLength(45);
  });
  it('checks exact single and combined source bytes including images identified during preparation', async () => {
    const max = 50 * 1024 ** 2;
    expect(MAX_CHAT_IMAGE_BYTES).toBe(max);
    expect(() => assertChatLocalFileSize(max, 'photo.JPG')).not.toThrow();
    expect(() => assertChatLocalFileSize(max + 1, 'photo.JPG')).toThrow('50 MiB');
    const image = (size: number): PendingChatAttachment => ({
      id: 'image', path: '/tmp/file.png', type: 'image', metadataJson: JSON.stringify({ fileVersion: { totalBytes: size } }),
    });
    const images = Array.from({ length: 4 }, () => image(max));
    expect(() => checkChatImages(images)).not.toThrow();
    expect(() => checkChatImages([image(max + 1)])).toThrow('50 MiB');
    const mixed = [...images, { ...image(1), type: 'file' }];
    expect(() => checkChatImages(mixed)).not.toThrow();
    await expect(prepareMessageAttachments(mixed, async item => ({ ...item, type: 'image' }))).rejects.toThrow('200 MiB');
  });
  it('prepares every item in order with at most two in flight and propagates errors', async () => {
    const items = createPendingChatAttachments(Array.from({ length: 9 }, (_, i) => '/tmp/' + i + '.bin'));
    let active = 0, peak = 0;
    const result = await prepareMessageAttachments(items, async item => {
      peak = Math.max(++active, peak);
      await Promise.resolve();
      active--;
      return item;
    });
    expect(peak).toBe(2);
    expect(result).toEqual(items);
    await expect(prepareMessageAttachments(items, async () => { throw new Error('read failed'); })).rejects.toThrow('read failed');
  });
  it('supports common image, workflow, text, office and PDF extensions', () => {
    const generic = createPendingChatAttachments(['/tmp/plugin.tgz', '/tmp/README', '/tmp/project.custom'], [], 8);
    expect(generic.map(item => item.type)).toEqual(['file', 'file', 'file']);
    expect(generic[0].mimeType).toBe('application/gzip');
    expect(generic[2].mimeType).toBe('application/octet-stream');
    expect(getChatAttachmentType('C:\\notes\\brief.TXT')).toBe('file');
    expect(getChatAttachmentMimeType('/tmp/report.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(getChatAttachmentMimeType('/tmp/budget.XLS')).toBe('application/vnd.ms-excel');
    expect(getChatAttachmentMimeType('/tmp/brief.pdf')).toBe('application/pdf');
    expect(getChatAttachmentType('/tmp/design.png')).toBe('image');
    expect(getChatAttachmentType('/tmp/workflow.canvas')).toBe('workflow');
  });

  it('normalizes extensions and creates bounded, non-duplicated attachments', () => {
    expect(getChatLocalFileExtension('C:\\notes\\brief.TXT?download=1')).toBe('txt');
    expect(getChatLocalFileExtension('C:\\notes\\brief #2.XLSX')).toBe('xlsx');
    const existing: PendingChatAttachment[] = [{ id: 'existing', type: 'file', path: '/tmp/a.txt', mimeType: 'text/plain' }];
    const added = createPendingChatAttachments(['/tmp/a.txt', '/tmp/b.xlsx', '/tmp/b.xlsx', '/tmp/c.pdf'], existing, 3);
    expect(added).toHaveLength(2);
    expect(added.map(item => item.mimeType)).toEqual([
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/pdf',
    ]);
  });

  it('routes a native drop at the release point and imports elsewhere when unclaimed', () => {
    const conversation = new EventTarget();
    const received = vi.fn((event: Event) => event.preventDefault());
    conversation.addEventListener(CHAT_ATTACHMENT_DROP, received);
    const closest = vi.fn(() => conversation);
    const elementFromPoint = vi.fn((x: number) => x === 50 ? { closest } : null);
    vi.stubGlobal('document', { elementFromPoint });
    try {
      const detail = { paths: ['C:\\Pictures\\logo.png', 'C:\\Notes\\brief.md'] };
      expect(routeChatAttachmentDrop({ x: 50, y: 100 }, detail)).toBe(true);
      expect(closest).toHaveBeenCalledWith(CHAT_ATTACHMENT_TARGET);
      expect(received.mock.calls[0][0]).toMatchObject({ detail });
      expect(routeChatAttachmentDrop({ x: 0, y: 100 }, detail)).toBe(false);
      expect(received).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('highlights only the conversation under the pointer and clears on leaving or dropping', () => {
    const chat = new EventTarget();
    const changes: boolean[] = [];
    chat.addEventListener(CHAT_ATTACHMENT_HOVER, event => changes.push((event as CustomEvent<boolean>).detail));
    vi.stubGlobal('document', { elementFromPoint: (x: number) => x < 300 ? { closest: () => chat } : null });
    try {
      updateChatAttachmentHover({ x: 100, y: 80 });
      updateChatAttachmentHover({ x: 120, y: 90 });
      updateChatAttachmentHover({ x: 320, y: 90 });
      updateChatAttachmentHover({ x: 120, y: 90 });
      updateChatAttachmentHover();
      expect(changes).toEqual([true, false, true, false]);
    } finally {
      updateChatAttachmentHover();
      vi.unstubAllGlobals();
    }
  });
});
