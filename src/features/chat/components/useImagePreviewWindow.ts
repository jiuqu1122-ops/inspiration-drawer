import { useEffect, useRef, useState } from 'react';

// Native preview reads can decode up to 24 megapixels before returning a PNG.
// Bound concurrent work across cards, including pending calls from a previous chat.
const waiting = new Set<() => Promise<void>>();
let reading = 0;

function drain() {
  for (const job of waiting) {
    if (reading >= 2) break;
    waiting.delete(job);
    reading++;
    void job().finally(() => { reading--; drain(); });
  }
}

export function queueImagePreview(job: () => Promise<void>) {
  waiting.add(job);
  drain();
  return () => { waiting.delete(job); };
}

type Size = { width: number; height: number };

// Release pixels after scrolling away, but keep the slot so the reader does not
// lose their place. An open preview dialog must keep its underlying URL alive.
export function useImagePreviewWindow<T extends HTMLElement>(enabled = true, pinned = false) {
  const container = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  const [placeholder, setPlaceholder] = useState<Size>();
  useEffect(() => {
    const element = container.current;
    if (!enabled || !element) { setVisible(false); return; }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    let disposed = false;
    let nearby = false;
    let release: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver(entries => {
      if (disposed || !entries.length) return;
      const { isIntersecting: next, boundingClientRect } = entries[entries.length - 1];
      if (nearby === next) return;
      nearby = next;
      clearTimeout(release);
      if (nearby) {
        setVisible(true);
      } else {
        const { width, height } = boundingClientRect;
        release = setTimeout(() => {
          if (disposed) return;
          if (width && height) setPlaceholder({ width, height });
          setVisible(false);
        }, 1500);
      }
    }, { root: element.closest?.('.chat-message-list'), rootMargin: '480px' });
    observer.observe(element);
    return () => { disposed = true; clearTimeout(release); observer.disconnect(); };
  }, [enabled]);
  return { container, active: enabled && (visible || pinned), placeholder };
}
