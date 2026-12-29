import { ImageOff } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { ChatGeneratedFile, ChatGeneratedMedia, ChatMessage } from '../model/chatTypes';
import { useReplyImage } from './ChatReplyImage';

type ImageItem = { id: string; callId: string; name: string; path: string };
type Preview = (image: ChatGeneratedMedia, related: ChatGeneratedMedia[]) => void;

const pathKey = (value: string) => value.replace(/\\/g, '/').toLowerCase();

// Only consider current, reconciled file cards. Use the digest to avoid showing
// a second copy of the same pixels, never to grant access or retire a file.
export function deliveryPreviews(message: ChatMessage, files: ChatGeneratedFile[], generated: ChatGeneratedMedia[]) {
  const items: ImageItem[] = [];
  const digests = new Set<string>();
  const paths = new Set<string>();
  const shown = new Set(generated.flatMap(item => item.path ? [item.type + ':' + pathKey(item.path)] : []));
  const mirrored = (file: ChatGeneratedFile, type: ChatGeneratedMedia['type']) => shown.has(type + ':' + pathKey(file.path))
    || (!!file.sourcePath && shown.has(type + ':' + pathKey(file.sourcePath)));
  for (const [index, file] of files.entries()) {
    const receipt = file.imageReceipt;
    if (!receipt || message.role !== 'assistant' || receipt.messageId !== message.id
      || (file.size !== undefined && (file.size < 1 || file.size > 16 * 1024 * 1024))) continue;
    paths.add(file.path);
    if (receipt.sha256 && digests.has(receipt.sha256)) continue;
    if (receipt.sha256) digests.add(receipt.sha256);
    if (mirrored(file, 'image')) continue;
    const id = 'delivery:' + receipt.callId + ':' + index;
    items.push({ id, callId: receipt.callId, name: file.name, path: file.path });
  }
  return { items, digests, paths, mirrored };
}

function DeliveredImage({ item, conversationId, messageId, snapshots, onOpen }: {
  item: ImageItem;
  conversationId: string;
  messageId: string;
  snapshots: { current: Map<string, ChatGeneratedMedia> };
  onOpen?: (image: ChatGeneratedMedia) => void;
}) {
  const { container, snapshot, setSnapshot, placeholder } = useReplyImage(conversationId, messageId, item.path, item.callId);
  const { id, name, path } = item;
  useEffect(() => {
    if (!snapshot) return;
    const loaded = snapshots.current;
    loaded.set(id, { id, name, type: 'image', url: snapshot, originalFile: { conversationId, path } });
    return () => { loaded.delete(id); };
  }, [snapshots, id, name, path, conversationId, snapshot]);
  const image = snapshot && <img alt={name} src={snapshot} decoding="async" onError={() => setSnapshot(null)} />;
  return <span ref={container} className="chat-delivery-previews__item" title={name} style={placeholder}>
    {snapshot ? onOpen ? <button type="button" aria-label={'放大查看 · ' + name} onClick={() => {
      const media = snapshots.current.get(id);
      if (media) onOpen(media);
    }}>{image}</button> : image : <span role="status">
      {snapshot === null ? <><ImageOff size={16} />预览不可用</> : '加载图片中'}
    </span>}
  </span>;
}

export function ChatDeliveryPreviews({ items, conversationId, messageId, onPreview }: {
  items: ImageItem[];
  conversationId: string;
  messageId: string;
  onPreview?: Preview;
}) {
  const snapshots = useRef(new Map<string, ChatGeneratedMedia>());
  if (!items.length) return null;
  const open = onPreview && ((image: ChatGeneratedMedia) =>
    onPreview(image, items.flatMap(item => snapshots.current.get(item.id) || [])));
  return <div className="chat-delivery-previews" role="group" aria-label="已交付图片">
    {items.map(item => <DeliveredImage key={JSON.stringify([conversationId, messageId, item.callId, item.path])} item={item} conversationId={conversationId}
      messageId={messageId} snapshots={snapshots} onOpen={open} />)}
  </div>;
}
