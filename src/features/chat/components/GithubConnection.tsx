import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Check, Copy, ExternalLink, Github } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { connectGithub, githubVerificationUrl, isGithubClientId, type GithubConnectionStatus, type GithubDevicePrompt } from '../skills/githubConnection';
import { githubSkillRequest } from '../skills/githubSkillClient';
import './GithubConnection.css';

type Props = { compact?: boolean; authorizationExpired?: boolean; resumePreview?: boolean; onConnected?: () => void };

export function GithubConnection({ compact, authorizationExpired, resumePreview, onConnected }: Props) {
  const [status, setStatus] = useState<GithubConnectionStatus>();
  const [clientId, setClientId] = useState('');
  const [prompt, setPrompt] = useState<GithubDevicePrompt>();
  const [busy, setBusy] = useState<'loading' | 'connecting' | 'disconnecting' | undefined>('loading');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const active = useRef<AbortController | null>(null);
  const button = compact ? '' : 'workbench-control workbench-control--outlined';
  const primary = compact ? 'is-primary' : 'workbench-control workbench-control--primary';

  const run = async (action: NonNullable<typeof busy>, task: (signal: AbortSignal) => Promise<void>) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(action);
    setError('');
    setCopied(false);
    try { await task(controller.signal); }
    catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPrompt(undefined);
        setBusy(undefined);
      }
    }
  };
  const load = () => run('loading', async signal => {
    const value = await githubSkillRequest<GithubConnectionStatus>({ operation: 'github_status' }, signal);
    if (signal.aborted) return;
    if (typeof value?.connected !== 'boolean') throw new Error('无法读取连接状态，请在 Windows 桌面端重试。');
    setStatus(value);
    setClientId(value.managed ? '' : value.clientId ?? '');
  });
  const cancel = () => {
    active.current?.abort();
    active.current = null;
    setPrompt(undefined);
    setBusy(undefined);
    setError('');
  };
  useEffect(() => {
    void load();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, []);

  const customId = !status?.managed && !status?.connected;
  const valid = customId ? isGithubClientId(clientId.trim()) : status?.configured;
  const connect = () => run('connecting', async signal => {
    if (!status || !valid) return;
    const result = await connectGithub(customId ? clientId.trim() : undefined, signal, setPrompt);
    if (!result || signal.aborted) return;
    setError('');
    setStatus({ ...status, connected: true, configured: true, login: result.login });
    onConnected?.();
  });
  const disconnect = () => run('disconnecting', async signal => {
    if (!status) return;
    await githubSkillRequest({ operation: 'github_disconnect' }, signal);
    if (signal.aborted) return;
    setStatus({ connected: false, managed: status.managed, configured: status.managed });
    setClientId('');
  });
  const assist = async (copy: boolean) => {
    if (!prompt) return;
    const controller = active.current;
    setError('');
    try {
      if (copy) await writeText(prompt.userCode);
      else await openUrl(githubVerificationUrl);
      if (copy && controller === active.current) setCopied(true);
    } catch {
      if (controller === active.current) setError(copy ? '复制失败，请手动选择验证码。' : '请在浏览器中手动打开 github.com/login/device。');
    }
  };

  return <section className="github-connection" aria-label="GitHub 账号">
    {busy === 'loading' ? <p role="status">正在读取连接状态…</p>
      : !status ? <button type="button" className={button} onClick={load}>重新读取连接状态</button>
      : status.connected && busy !== 'connecting' ? <>
        <div className="github-connection__row">
          <strong role="status">{authorizationExpired ? '授权已失效' : <><Check size={14} />已连接 GitHub</>}{status.login && ` · @${status.login}`}</strong>
          <div className="github-connection__row">
            <button type="button" className={authorizationExpired ? primary : button} disabled={!!busy || !valid} onClick={connect}>重新授权</button>
            <button type="button" className={button} disabled={!!busy} onClick={disconnect}>{busy ? '正在断开…' : '断开连接'}</button>
          </div>
        </div>
        {resumePreview && <p>重新授权后自动重试本次检查。</p>}
        <p>断开后将移除本机凭据，恢复匿名访问。已安装的技能会保留。</p>
      </> : busy === 'connecting' ? <>
        {prompt ? <>
          <p role="status">在浏览器中输入以下设备验证码并确认授权。请勿将验证码分享给他人。</p>
          <div className="github-connection__row">
            <code>{prompt.userCode}</code>
            <button type="button" className={button} onClick={() => void assist(true)}><Copy size={13} />{copied ? '已复制' : '复制验证码'}</button>
          </div>
          <p>等待授权，验证码将在 {new Date(prompt.expiresAt).toLocaleTimeString('zh-CN')} 过期。</p>
        </> : <p role="status">正在申请设备验证码…</p>}
        <div className="github-connection__row">
          {prompt && <button type="button" className={button} onClick={() => void assist(false)}>github.com/login/device<ExternalLink size={12} /></button>}
          <button type="button" className={button} onClick={cancel}>取消授权</button>
        </div>
      </> : <>
        <p>可以匿名安装公开技能。优先下载公开源码包，只有查询 GitHub API 时才会用到账号额度。</p>
        {!status.managed && <>
          <p>此版本未内置 Client ID。请在自己的 GitHub OAuth App 中启用 Device Flow，仅填写公开的 Client ID。请勿粘贴密钥或令牌。</p>
          <label>OAuth App Client ID
            <span className={compact ? undefined : 'workbench-field'}><input autoComplete="off" spellCheck={false} value={clientId}
              aria-invalid={!!clientId && !valid} onChange={event => { setClientId(event.target.value); setError(''); }} /></span>
          </label>
          {clientId && !valid && <p role="alert">请输入 20 位的 OAuth App Client ID。</p>}
        </>}
        <p>将打开 GitHub 设备授权页，凭据仅保存在本机。{resumePreview && '授权后自动重试本次检查。'}</p>
        <button type="button" className={primary} onClick={connect} disabled={!valid}><Github size={14} />连接 GitHub</button>
      </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
