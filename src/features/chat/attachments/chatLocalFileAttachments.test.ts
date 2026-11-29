import { MAX_CHAT_LOCAL_FILE_BYTES } from './chatLocalFileAttachments';
import { describe, expect, it, vi } from 'vitest';
import {
  assertChatLocalFileSize,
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
  it('keeps dropped Markdown and ordinary JSON as files and accepts exactly 30 MiB', () => {
    const markdown = createDroppedChatAttachment(new File(['# 设计 brief'], '设计.md', { type: 'text/markdown' }));
    expect(markdown.type).toBe('file');
    expect(markdown.droppedFile).toBeInstanceOf(File);
    expect(chatLocalAttachmentName(markdown)).toBe('设计.md');
    expect(getChatAttachmentType('/tmp/data.json')).toBe('file');
    expect(() => assertChatLocalFileSize(MAX_CHAT_LOCAL_FILE_BYTES, '设计.md')).not.toThrow();
    expect(() => assertChatLocalFileSize(MAX_CHAT_LOCAL_FILE_BYTES + 1, '设计.md')).toThrow('30 MB');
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
