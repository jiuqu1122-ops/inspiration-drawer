import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { ErrorLogExport } from '../../diagnostics/ErrorLogExport';

type NetworkStatus = { direct: boolean; route: string; message: string };

export function WorkbenchNetworkSettings() {
  const [address, setAddress] = useState('');
  const [savedAddress, setSavedAddress] = useState('');
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState('');
  const [status, setStatus] = useState<NetworkStatus>();
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    void Promise.all([invoke<string>('get_network_proxy'), invoke<NetworkStatus>('network_repair_status')]).then(([proxy, state]) => {
      if (!active) return;
      setStatus(state);
      setAddress(proxy);
      setSavedAddress(proxy);
    }).catch(error => {
      console.warn('读取代理设置失败', error);
      setFailed(true);
      if (active) setNotice('读取代理设置失败');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  async function save(proxy: string) {
    setBusy(true);
    setFailed(false);
    setNotice('');
    try {
      const saved = await invoke<string>('set_network_proxy', { proxy });
      setAddress(saved);
      setSavedAddress(saved);
      setStatus(await invoke<NetworkStatus>('network_repair_status'));
      setNotice(saved ? '代理已保存' : '已切换到系统代理');
    } catch (error) {
      setFailed(true);
      setNotice('保存失败，请检查代理地址');
    } finally {
      setBusy(false);
    }
  }

  async function repair(restore = false) {
    setBusy(true);
    setChecking(!restore);
    setFailed(false);
    setNotice('');
    try {
      const next = await invoke<NetworkStatus>(restore ? 'restore_network' : 'repair_network');
      setStatus(next);
      setNotice(next.message);
      if (restore || next.direct) {
        const proxy = await invoke<string>('get_network_proxy');
        setAddress(proxy);
        setSavedAddress(proxy);
      }
    } catch {
      setFailed(true);
      setNotice('未能确认网络设置，请重新打开此页核对后重试。');
    } finally {
      setChecking(false);
      setBusy(false);
    }
  }

  return <section aria-label="网络代理">
    <div className="workbench-settings__row">
      <div>
        <h4>网络修复</h4>
        {status && <p>当前连接 · {status.route}{status.direct ? '（修复后）' : ''}</p>}
        <p>检测灵感服务。代理连不上且直连可用时，仅将本应用切换为直连，不改系统网络。可随时恢复。</p>
      </div>
      <div className="workbench-settings__choices">
        <button type="button" className="workbench-control workbench-control--primary" disabled={busy}
          onClick={() => void repair()}>{checking ? '正在检测…' : '一键修复'}</button>
        {status?.direct && <button type="button" disabled={busy} onClick={() => void repair(true)}>恢复原设置</button>}
      </div>
    </div>
    {notice && <p role={failed ? 'alert' : 'status'} className="workbench-settings__row">{notice}</p>}
    <div className="workbench-settings__row">
      <div><h4>代理设置</h4><p>{status?.direct ? '直连中，另存设置将替换原代理' : savedAddress ? '手动代理' : '跟随系统'}</p></div>
      <form className="workbench-settings__choices" onSubmit={event => {
        event.preventDefault();
        if (!busy && address.trim()) void save(address.trim());
      }}>
        <input className="workbench-control workbench-control--outlined" aria-label="代理地址" type="password"
          value={address} onChange={event => setAddress(event.target.value)} placeholder="127.0.0.1:7897"
          autoComplete="off" spellCheck={false} disabled={busy} />
        <button type="submit" disabled={busy || !address.trim()}>保存</button>
        <button type="button" disabled={busy} onClick={() => void save('')}>跟随系统</button>
      </form>
    </div>
    <ErrorLogExport />
  </section>;
}
