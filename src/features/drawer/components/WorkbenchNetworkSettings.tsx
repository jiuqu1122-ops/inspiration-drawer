import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';

export function WorkbenchNetworkSettings() {
  const [address, setAddress] = useState('');
  const [savedAddress, setSavedAddress] = useState('');
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    void invoke<string>('get_network_proxy').then(proxy => {
      if (!active) return;
      setAddress(proxy);
      setSavedAddress(proxy);
    }).catch(error => {
      console.warn('读取代理设置失败', error);
      if (active) setNotice('读取代理设置失败');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  async function save(proxy: string) {
    setBusy(true);
    setNotice('');
    try {
      const saved = await invoke<string>('set_network_proxy', { proxy });
      setAddress(saved);
      setSavedAddress(saved);
      setNotice(saved ? '代理已保存' : '已切换到系统代理');
    } catch (error) {
      console.warn('保存代理设置失败', error);
      setNotice('保存失败，请检查代理地址');
    } finally {
      setBusy(false);
    }
  }

  return <section aria-label="网络代理">
    <div className="workbench-settings__row">
      <div><h4>代理设置</h4><p>{savedAddress ? '手动代理' : '跟随系统'}</p></div>
      <form className="workbench-settings__choices" onSubmit={event => {
        event.preventDefault();
        if (!busy && address.trim()) void save(address.trim());
      }}>
        <input className="workbench-control workbench-control--outlined" aria-label="代理地址"
          value={address} onChange={event => setAddress(event.target.value)} placeholder="127.0.0.1:7897"
          autoComplete="off" spellCheck={false} disabled={busy} />
        <button type="submit" disabled={busy || !address.trim()}>保存</button>
        <button type="button" disabled={busy} onClick={() => void save('')}>跟随系统</button>
      </form>
    </div>
    {notice && <p role="status" className="workbench-settings__row">{notice}</p>}
  </section>;
}
