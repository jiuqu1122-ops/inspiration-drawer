import { File, Image as ImageIcon, X } from 'lucide-react';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { ChatAttachment, ChatGeneratedMedia, PendingChatAttachment } from '../model/chatTypes';
import { getChatAttachmentDisplayName } from '../attachments/chatWorkflowAttachments';

type AttachmentLike = ChatAttachment | PendingChatAttachment;

export const attachmentGalleryImage = (attachment: AttachmentLike): ChatGeneratedMedia => ({
  id: 'attachment:' + attachment.id,
  type: 'image',
  path: attachment.path,
  thumbnail: attachment.thumbnailPath || undefined,
  name: getChatAttachmentDisplayName(attachment),
});

const attachmentPreview = (attachment: AttachmentLike) => {
  const source = attachment.thumbnailPath || attachment.path;
  if (!source) return '';
  if (/^(?:https?:|data:|blob:|asset:)/i.test(source)) return source;
  try { return convertFileSrc(source); } catch (_) { return source; }
};

export function ChatAttachmentList({
  attachments,
  onRemove,
  onPreview,
  compact = false,
}: {
  attachments: AttachmentLike[];
  onRemove?: (id: string) => void;
  compact?: boolean;
  onPreview?: (media: ChatGeneratedMedia) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className={`chat-attachments ${compact ? 'chat-attachments--compact' : ''}`}>
      {attachments.map(attachment => {
        const preview = attachment.type === 'image' ? attachmentPreview(attachment) : '';
        const name = getChatAttachmentDisplayName(attachment);
        return (
          <div key={attachment.id} className="chat-attachment" title={name}>
            {preview && onPreview && attachment.path ? (
              <button type="button" className="chat-attachment__preview" aria-label={'预览 ' + name}
                onClick={() => onPreview(attachmentGalleryImage(attachment))}>
                <img src={preview} alt={name} className="chat-attachment__image" loading="lazy" decoding="async" />
              </button>
            ) : preview ? (
              <img src={preview} alt={name} className="chat-attachment__image" loading="lazy" decoding="async" />
            ) : (
              <span className="chat-attachment__file">
                {attachment.type === 'image' ? <ImageIcon size={14} /> : <File size={14} />}
              </span>
            )}
            {(!compact || attachment.type !== 'image') && <span className="chat-attachment__name">{name}</span>}
            {onRemove && (
              <button type="button" className="chat-attachment__remove" onClick={() => onRemove(attachment.id)} aria-label={`移除 ${name}`}>
                <X size={12} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
