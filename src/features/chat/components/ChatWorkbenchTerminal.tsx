import { invoke } from '@tauri-apps/api/core';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef, useState } from 'react';
import '@xterm/xterm/css/xterm.css';

type Output = { text: string; closed: boolean; error: string };

export function ChatWorkbenchTerminal({ conversationId, directory }: { conversationId: string; directory: string }) {
  const target = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [state, setState] = useState<'connecting' | 'running' | 'closed'>('connecting');
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const terminalId = crypto.randomUUID();
    const capability = <T,>(operation: string, args: object = {}) => invoke<T>('desktop_harness_capability', {
      conversationId, request: { operation, terminalId, ...args },
    });
    const colors = getComputedStyle(element);
    const theme = {
      background: colors.getPropertyValue('--chat-raised').trim() || '#202023',
      foreground: colors.getPropertyValue('--chat-text').trim() || '#eaeaea',
    };
    // Resolve var() aliases through actual inherited foreground and background properties.
    theme.background = colors.backgroundColor || theme.background;
    theme.foreground = colors.color || theme.foreground;
    const terminal = new Terminal({ fontFamily: 'Consolas, monospace', fontSize: 12, scrollback: 2500, cursorBlink: true, allowProposedApi: false, theme });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    fit.fit();
    const dimensions = () => ({ cols: terminal.cols, rows: terminal.rows });
    const opened = capability('terminal_open', { directory, ...dimensions() });
    const report = (reason: unknown) => { if (!disposed) { setError(String(reason)); setState('closed'); } };
    const poll = async () => {
      try {
        const output = await capability<Output>('terminal_poll');
        if (disposed) return;
        if (output.text) terminal.write(output.text);
        if (output.error) report(output.error);
        if (output.closed) { setState('closed'); return; }
        timer = setTimeout(() => void poll(), output.text ? 65 : 170);
      } catch (reason) { report(reason); }
    };
    const handleData = terminal.onData(text => {
      void opened.then(() => { if (!disposed) return capability('terminal_write', { text }); }).catch(report);
    });
    const resize = new ResizeObserver(() => {
      if (disposed || !element.clientWidth || !element.clientHeight) return;
      const before = dimensions();
      fit.fit();
      if (before.cols === terminal.cols && before.rows === terminal.rows) return;
      void opened.then(() => { if (!disposed) return capability('terminal_resize', dimensions()); }).catch(report);
    });
    resize.observe(element);
    void opened.then(() => {
      if (disposed) return;
      setState('running');
      terminal.focus();
      void poll();
    }).catch(report);
    return () => {
      disposed = true;
      clearTimeout(timer);
      resize.disconnect();
      handleData.dispose();
      terminal.dispose();
      void opened.then(() => capability('terminal_close')).catch(() => {});
    };
  }, [conversationId, directory, generation]);
  return <div className="chat-workbench-pty">
    <div ref={target} className="chat-workbench-pty__surface" aria-label="PowerShell 终端" />
    {error && <p role="status">{error}</p>}
    {state === 'connecting' && <p role="status">正在连接项目终端…</p>}
    {state === 'closed' && <button type="button" onClick={() => { setError(''); setState('connecting'); setGeneration(value => value + 1); }}>重新连接</button>}
  </div>;
}
