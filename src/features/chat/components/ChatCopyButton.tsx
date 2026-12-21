import { isTauri } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';

async function writeClipboard(text: string) {
  if (isTauri()) {
    try {
      await writeText(text);
      return;
    } catch {
      // Some auxiliary windows only have the Web Clipboard API.
    }
  }
  await navigator.clipboard.writeText(text);
}

type CopyState = 'idle' | 'pending' | 'copied' | 'failed';

export function ChatCopyButton({ text, kind }: { text: string; kind: 'user' | 'assistant' | 'code' }) {
  const [state, setState] = useState<CopyState>('idle');
  useEffect(() => {
    if (state !== 'copied' && state !== 'failed') return;
    const timer = setTimeout(() => setState('idle'), state === 'copied' ? 1800 : 3500);
    return () => clearTimeout(timer);
  }, [state]);

  async function copy() {
    if (state === 'pending' || !text) return;
    setState('pending');
    try {
      await writeClipboard(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  }

  const iconOnly = kind === 'user';
  const label = iconOnly ? '复制消息' : kind === 'code' ? '复制代码' : '复制';
  const feedback = state === 'copied' ? '已复制' : state === 'failed' ? '复制失败，请重试' : state === 'pending' ? '复制中…' : '';
  const Icon = state === 'copied' ? Check : Copy;
  return <>
    {iconOnly && <span className="chat-message__copy-feedback" role="status">{feedback}</span>}
    <button type="button" onClick={copy} aria-busy={state === 'pending'} aria-label={label} title={feedback || label}>
      <Icon aria-hidden="true" size={iconOnly ? 13 : kind === 'code' ? 11 : 12} />
      {!iconOnly && <span aria-live="polite">{feedback || '复制'}</span>}
    </button>
  </>;
}
