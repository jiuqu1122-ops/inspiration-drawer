import { Plus, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { parseChatBrowserAddress } from '../runtime/chatBrowserAddress';
import { useChatBrowserSiteIcon } from '../runtime/useChatBrowserSiteIcon';
import { chatBrowserBookmarkLabel } from '../storage/chatBrowserBookmarks';
import type { BrowserBookmarks } from './ChatWorkbenchPreview';

// Some sites supply complete app tiles, others supply only a transparent logo.
// Sample the middle of all four edges, avoiding any pre-rounded corners.
function fitSiteIcon(image: HTMLImageElement) {
  const sample = document.createElement('canvas');
  sample.width = sample.height = 8;
  const ctx = sample.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(image, 0, 0, 8, 8);
  const pixels = ctx.getImageData(0, 0, 8, 8).data;
  const filled = [3, 4, 24, 32, 31, 39, 59, 60].every(index => {
    const i = 4 * index;
    return pixels[i + 3] > 235 && Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) < 235;
  });
  image.toggleAttribute('data-full', filled);
}

function SiteIcon({ url }: { url: string }) {
  const icon = useChatBrowserSiteIcon(url);
  const [failed, setFailed] = useState<string>();
  const host = new URL(url).hostname.replace(/^www\./i, '');
  const hue = Array.from(host).reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0);
  return icon && icon !== failed
    ? <span className="chat-bookmark__icon" aria-hidden="true">
      <img src={icon} alt="" decoding="async" draggable={false}
        onLoad={event => fitSiteIcon(event.currentTarget)} onError={() => setFailed(icon)} />
    </span>
    : <span className="chat-bookmark__icon chat-bookmark__initial" aria-hidden="true"
      style={{ backgroundColor: `hsl(${hue} 48% 41%)` }}>{host[0]?.toUpperCase()}</span>;
}

function BookmarkEditor({ add, onClose }: { add: BrowserBookmarks['add']; onClose: () => void }) {
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  return <form className="chat-bookmark-editor" aria-label="添加常用网址" onKeyDown={event => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    if (!event.nativeEvent.isComposing) onClose();
  }} onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    let url: string | undefined;
    try { url = parseChatBrowserAddress(String(form.get('url') ?? '')); }
    catch { /* Show the same inline validation for empty and malformed input. */ }
    if (!url) {
      setError('请输入有效的网址，例如 example.com');
      input.current?.focus();
      return;
    }
    if (!add(url, String(form.get('name') ?? '').trim())) {
      setError('暂时无法保存网址，请重试。');
      return;
    }
    onClose();
  }}>
    <label>网址<input ref={input} autoFocus name="url" inputMode="url" autoComplete="off" spellCheck={false}
      placeholder="example.com" aria-describedby={error ? errorId : undefined} onChange={() => setError('')} /></label>
    <label>名称<input name="name" placeholder="选填，默认显示网址" autoComplete="off" /></label>
    {error && <p id={errorId} role="alert">{error}</p>}
    <div>
      <button type="button" onClick={onClose}>取消</button>
      <button type="submit">添加</button>
    </div>
  </form>;
}

export function WorkspaceBookmarks({ bookmarks, onOpenUrl, allowEmpty = false }: {
  bookmarks: BrowserBookmarks;
  onOpenUrl: (url: string) => void;
  allowEmpty?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  if (!allowEmpty && !bookmarks.items.length && !adding) return null;
  const title = allowEmpty ? '常用网址' : '常用网页';
  const closeEditor = () => {
    setAdding(false);
    addButton.current?.focus({ preventScroll: true });
  };
  return <section className="chat-workspace-bookmarks" aria-label={title}>
    <header className="chat-workspace-home__heading"><h2>{title}</h2></header>
    {adding && <BookmarkEditor add={bookmarks.add} onClose={closeEditor} />}
    <ul>
      {bookmarks.items.map(item => {
        const label = chatBrowserBookmarkLabel(item);
        return <li key={item.url}>
          <button type="button" className="chat-bookmark__tile" title={item.url} onClick={() => onOpenUrl(item.url)}>
            <SiteIcon url={item.url} />
            <span className="chat-bookmark__name">{label}</span>
          </button>
          <button type="button" className="chat-bookmark__remove" aria-label={`取消收藏 ${label}`}
            title="取消收藏" onClick={() => bookmarks.remove(item.url)}><X size={12} /></button>
        </li>;
      })}
      <li>
        <button type="button" className="chat-bookmark__tile" ref={addButton} aria-label="添加网址" aria-expanded={adding}
          onClick={() => setAdding(!adding)}>
          <span className="chat-bookmark__icon chat-bookmark__add" aria-hidden="true"><Plus size={20} strokeWidth={2.4} /></span>
          <span className="chat-bookmark__name">添加网址</span>
        </button>
      </li>
    </ul>
  </section>;
}
