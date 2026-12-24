import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, X } from 'lucide-react';
import './chatSvgPreview.css';
export function ChatSvgPreview({name,source,url,onClose}:{name?:string;source?:string;url:string;onClose:()=>void}){
  const title = name || 'SVG 矢量图';
  const close=useRef<HTMLButtonElement>(null);const[copied,setCopied]=useState(false);
  useEffect(()=>{const previous=document.activeElement;close.current?.focus();const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.stopPropagation();onClose();}};window.addEventListener('keydown',key,true);return()=>{window.removeEventListener('keydown',key,true);if(previous instanceof HTMLElement&&previous.isConnected)previous.focus();};},[onClose]);
  return createPortal(
    <div className="chat-svg-preview-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="chat-svg-preview" role="dialog" aria-modal="true" aria-label="SVG 矢量图预览">
        <header>
          <span className="chat-svg-preview__filename" title={title} dir="auto">{title}</span>
          <div className="chat-svg-preview__actions">
            {source && <button type="button" onClick={() => void navigator.clipboard.writeText(source).then(() => setCopied(true)).catch(() => setCopied(false))}>
              <Copy size={13} />{copied ? '已复制' : '复制 SVG'}
            </button>}
            <button type="button" ref={close} onClick={onClose} aria-label="关闭 SVG 预览"><X size={15} /></button>
          </div>
        </header>
        <div className="chat-svg-preview__image"><img src={url} alt={title} /></div>
        {name && <footer>SVG 可无损缩放。要保存副本，请在文件行的「更多」中选择「另存为」。</footer>}
      </section>
    </div>,
    document.body,
  );
}
