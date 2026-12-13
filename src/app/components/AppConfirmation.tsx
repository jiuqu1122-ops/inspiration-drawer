import { useEffect, useRef, useSyncExternalStore } from 'react';
import { CircleHelp, X } from 'lucide-react';
import '../../features/chat/components/chatToolApproval.css';
import './appConfirmation.css';

type Options = { title?: string; okLabel?: string; cancelLabel?: string; kind?: string; signal?: AbortSignal };
type Request = { message: string; options: Options; resolve: (accepted: boolean) => void };
const pending: Request[] = [];
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function confirm(message: string, options: Options = {}): Promise<boolean> {
  return new Promise(resolve => {
    const signal = options.signal;
    if (signal?.aborted) { resolve(false); return; }
    const request: Request = { message, options, resolve: accepted => {
      signal?.removeEventListener('abort', abort);
      resolve(accepted);
    } };
    const abort = () => {
      const index = pending.indexOf(request);
      if (index < 0) return;
      pending.splice(index, 1);
      request.resolve(false);
      notify();
    };
    signal?.addEventListener('abort', abort, { once: true });
    pending.push(request);
    notify();
  });
}

function Confirmation({ request }: { request: Request }) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    cancel.current?.focus();
    return () => dialog?.close();
  }, [request]);
  const settle = (accepted: boolean) => {
    if (pending[0] !== request) return;
    pending.shift();
    request.resolve(accepted);
    notify();
  };
  const { message, options } = request;
  return <dialog className="app-confirmation" ref={ref} aria-labelledby="app-confirm-title" aria-describedby="app-confirm-message"
    onCancel={event => { event.preventDefault(); settle(false); }}>
    <section className="chat-approval">
      <div className="chat-prompt__header">
        <span><CircleHelp size={14} aria-hidden="true" />确认</span>
        <button type="button" className="chat-prompt__close" aria-label="关闭并取消"
          onClick={() => settle(false)}><X size={16} aria-hidden="true" /></button>
      </div>
      <div className="chat-approval__copy">
        <h2 id="app-confirm-title">{options.title || '确认操作'}</h2>
        <p id="app-confirm-message">{message}</p>
      </div>
      <div className="chat-approval__actions">
        <button ref={cancel} type="button" autoFocus onClick={() => settle(false)}>{options.cancelLabel || '取消'}</button>
        <button type="button" className="chat-approval__allow" onClick={() => settle(true)}>{options.okLabel || '确认'}</button>
      </div>
    </section>
  </dialog>;
}

export function AppConfirmationHost() {
  const request = useSyncExternalStore(subscribe, () => pending[0]);
  return request ? <Confirmation request={request} /> : null;
}
