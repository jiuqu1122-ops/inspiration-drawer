import { invoke } from '@tauri-apps/api/core';
import { confirm } from '../../../app/components/AppConfirmation';
import { useCallback, useEffect, useState } from 'react';

type ServiceStatus = 'starting' | 'running' | 'ready' | 'stopping' | 'stopped' | 'exited' | 'failed';
type Service = { id: string; label: string; port: number; status: ServiceStatus; error?: string; outcome?: { exitCode: number | null } };
type StreamTail = { text: string; nextOffset: number; lossy: boolean };
type ServicePoll = Service & { stdout: StreamTail; stderr: StreamTail };

const active = (status: ServiceStatus) => ['starting', 'running', 'ready', 'stopping'].includes(status);
const labels: Record<ServiceStatus, string> = { starting: '正在启动', running: '等待端口就绪', ready: '已就绪',
  stopping: '正在停止', stopped: '已停止', exited: '已退出', failed: '服务未正常结束' };
const serviceCall = <T,>(conversationId: string, operation: string, args: object = {}) => invoke<T>('desktop_harness_capability', {
  conversationId, request: { operation, ...args },
});

function ServiceLog({ conversationId, service, onChange }: { conversationId: string; service: Service; onChange: (row: Service) => void }) {
  const [output, setOutput] = useState({ stdout: '', stderr: '' });
  const [error, setError] = useState('');
  const { id } = service;
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    let stdoutOffset = 0, stderrOffset = 0;
    const append = (text: string, tail: StreamTail) => (tail.lossy ? '…\n' + tail.text : text + tail.text).slice(-48_000);
    const tick = async () => {
      try {
        const row = await serviceCall<ServicePoll>(conversationId, 'service_poll', { serviceId: id, stdoutOffset, stderrOffset });
        if (!live) return;
        stdoutOffset = row.stdout.nextOffset;
        stderrOffset = row.stderr.nextOffset;
        setOutput(previous => ({ stdout: append(previous.stdout, row.stdout), stderr: append(previous.stderr, row.stderr) }));
        onChange(row);
        if (active(row.status)) timer = setTimeout(() => void tick(), 650);
      } catch (reason) { if (live) setError(String(reason)); }
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  }, [conversationId, id, onChange]);
  return <div className="chat-service-log">
    {service.error && <p role="status">{service.error}</p>}
    {error && <p role="status">{error}</p>}
    {output.stderr && <pre aria-label="错误日志">{output.stderr}</pre>}
    <pre aria-label="服务日志">{output.stdout || '等待进程输出…'}</pre>
  </div>;
}

export function ChatProjectServices({ conversationId, projectPath, directory, allowStart }: {
  conversationId: string; projectPath: string; directory: string; allowStart: boolean;
}) {
  const [services, setServices] = useState<Service[]>([]);
  const [selected, setSelected] = useState('');
  const [command, setCommand] = useState('');
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selectedService = services.find(row => row.id === selected);
  const update = useCallback((row: Service) => setServices(items => {
    const previous = items.find(item => item.id === row.id);
    if (!previous) return [...items, row];
    if (!active(previous.status) && active(row.status)) return items;
    return items.map(item => item.id === row.id ? row : item);
  }), []);
  useEffect(() => {
    let live = true;
    if (allowStart) void serviceCall<Service[]>(conversationId, 'service_list').then(rows => {
      if (!live) return;
      setServices(rows);
      setSelected(previous => previous || rows[rows.length - 1]?.id || '');
    }).catch(reason => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [conversationId, allowStart]);
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await work(); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  const start = () => run(async () => {
    if (!allowStart || !command.trim() || !/^[0-9]{4,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw new Error('请输入启动命令和 1024–65535 的本地端口。');
    const approved = await confirm(`在项目的 ${directory || '根目录'} 启动服务？\n\n${command}\n\n本地端口 ${port}`, {
      title: '启动项目服务', okLabel: '启动', cancelLabel: '取消',
    });
    if (!approved) return;
    const row = await serviceCall<Service>(conversationId, 'service_start', {
      expectedRoot: projectPath, command: command.trim(), port: Number(port), directory: directory || '.',
    });
    update(row);
    setSelected(row.id);
  });
  return <section className="chat-project-services" aria-label="项目服务">
    {allowStart ? <form onSubmit={event => { event.preventDefault(); void start(); }}>
      <label>PowerShell 启动命令<input value={command} maxLength={4000} placeholder="例如 npm run dev" onChange={event => setCommand(event.target.value)} /></label>
      <label>本地端口<input value={port} maxLength={5} inputMode="numeric" placeholder="5173" onChange={event => setPort(event.target.value)} /></label>
      <button type="submit" disabled={busy || !command.trim() || !port}>启动服务</button>
    </form> : <p>在完全权限的项目会话中可启动服务。</p>}
    {error && <p role="alert">{error}</p>}
    {services.length > 0 && <label className="chat-project-services__selection">进程
      <select value={selected} onChange={event => setSelected(event.target.value)}>
        {services.map(row => <option key={row.id} value={row.id}>{row.port} · {labels[row.status]}</option>)}
      </select></label>}
    {selectedService && <>
      <div className="chat-project-services__status"><span role="status">{labels[selectedService.status]}{selectedService.outcome?.exitCode != null && ` · 退出码 ${selectedService.outcome.exitCode}`}</span>
        {active(selectedService.status) && <button type="button" disabled={busy || selectedService.status === 'stopping'} onClick={() => void run(async () => {
          const row = await serviceCall<Service>(conversationId, 'service_stop', { serviceId: selectedService.id });
          if (row) update(row);
        })}>停止服务</button>}</div>
      {allowStart && <ServiceLog key={selectedService.id} conversationId={conversationId} service={selectedService} onChange={update} />}
    </>}
  </section>;
}
