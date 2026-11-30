import { ArrowLeft, ArrowRight, ChevronDown, KeyRound, LoaderCircle, Mail, UserRound } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { APP_DISPLAY_NAME } from '../appBrand';

type AccountLoginDialogProps = {
  authorization?: { title: string; description: string; contact?: boolean };
  checking: boolean;
  email: string;
  displayName: string;
  inviteCode: string;
  code: string;
  codeSent: boolean;
  sending: boolean;
  verifying: boolean;
  error: string;
  machineId?: string;
  onEmail: (email: string) => void;
  onDisplayName: (name: string) => void;
  onInviteCode: (code: string) => void;
  onCode: (code: string) => void;
  onChangeEmail: () => void;
  onClearError: () => void;
  onSend: () => Promise<void>;
  onVerify: () => Promise<void>;
  onRetry: () => void;
};

export function AccountLoginDialog({
  authorization, checking, email, displayName, inviteCode, code, codeSent, sending, verifying, error, machineId,
  onEmail, onDisplayName, onInviteCode, onCode, onChangeEmail, onClearError, onSend, onVerify, onRetry,
}: AccountLoginDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const [registering, setRegistering] = useState(false);
  const [copyNotice, setCopyNotice] = useState('');
  const bindingConflict = /已有授权的账户不一致|本机已绑定其他账号/.test(error);
  const titleId = useId();
  const descriptionId = useId();
  const busy = sending || verifying || checking;
  const canUseEmail = !authorization;
  const title = authorization?.title || (registering ? `创建 ${APP_DISPLAY_NAME} 账户` : `登录 ${APP_DISPLAY_NAME}`);
  const description = authorization?.description || (codeSent ? '请输入邮件中的 6 位验证码。' : '使用邮箱验证码继续。');

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  useEffect(() => {
    if (!canUseEmail) return;
    (codeSent ? codeRef : emailRef).current?.focus({ preventScroll: true });
  }, [canUseEmail, codeSent]);
  useEffect(() => { setCopyNotice(''); }, [error]);

  const switchMode = () => {
    if (registering) {
      onDisplayName('');
      onInviteCode('');
    }
    onClearError();
    setRegistering(!registering);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (codeSent) void onVerify();
    else void onSend();
  };

  return <dialog ref={dialogRef} data-license-gate="true" className="workbench-dialog workbench-login-dialog"
    aria-labelledby={titleId} aria-describedby={descriptionId} onCancel={event => event.preventDefault()}>
    <header className="workbench-login-dialog__header">
      <KeyRound aria-hidden="true" />
      <div>
        <h2 id={titleId}>{title}</h2>
        <p id={descriptionId}>{description}</p>
      </div>
    </header>
    {authorization ? <div className="workbench-login-dialog__authorization">
      {authorization.contact && <p>授权支持&#12288;<span>VX:jiuquz</span></p>}
      <button type="button" className="workbench-control workbench-control--primary" onClick={onRetry} disabled={checking}>
        {checking && <LoaderCircle className="chat-spin" />}{checking ? '正在读取授权…' : '重新检查授权'}
      </button>
    </div> : <>
      {codeSent && <div className="workbench-login-dialog__recipient">
        <Mail aria-hidden="true" /><span title={email}>{email}</span>
        <button type="button" className="workbench-control" onClick={onChangeEmail} disabled={busy}>
          <ArrowLeft aria-hidden="true" />更换邮箱
        </button>
      </div>}
      <form onSubmit={submit} className="workbench-login-dialog__form" aria-busy={busy}>
        {!codeSent && <label>
          <span>邮箱</span>
          <span className="workbench-field">
            <Mail aria-hidden="true" />
            <input ref={emailRef} type="email" autoComplete="email" required maxLength={254} placeholder="name@example.com"
              value={email} onChange={event => onEmail(event.currentTarget.value)} readOnly={busy} />
          </span>
        </label>}
        {registering && <label>
          <span>用户名</span>
          <span className="workbench-field">
            <UserRound aria-hidden="true" />
            <input autoComplete="nickname" required minLength={2} maxLength={32} placeholder="填写 2–32 个字符"
              value={displayName} onChange={event => onDisplayName(event.currentTarget.value)} readOnly={busy} />
          </span>
        </label>}
        {registering && <details className="workbench-login-dialog__invite">
          <summary>邀请码 <small>选填</small><ChevronDown aria-hidden="true" /></summary>
          <span className="workbench-field">
            <input aria-label="邀请码" autoComplete="off" maxLength={16} value={inviteCode} readOnly={busy}
              onChange={event => onInviteCode(event.currentTarget.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
          </span>
        </details>}
        {codeSent && <label>
          <span>验证码</span>
          <span className="workbench-field workbench-login-dialog__code">
            <input ref={codeRef} required maxLength={6} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}"
              value={code} onChange={event => onCode(event.currentTarget.value.replace(/\D/g, '').slice(0, 6))} readOnly={busy} />
          </span>
        </label>}
        {error && <p className="workbench-login-dialog__error" role="alert">{error}</p>}
        {bindingConflict && machineId && <div>
          <button className="workbench-control" type="button" onClick={() => void writeText(machineId)
            .then(() => setCopyNotice('已复制本机设备编号。'), () => setCopyNotice('复制失败，请重试。'))}>复制本机设备编号</button>
          {copyNotice && <p role="status">{copyNotice}</p>}
        </div>}
        <button className="workbench-control workbench-control--primary workbench-login-dialog__continue" type="submit"
          disabled={busy || (codeSent ? code.length !== 6 : !email.trim()) || (registering && displayName.trim().length < 2)}>
          {sending || verifying ? <LoaderCircle className="chat-spin" aria-hidden="true" /> : <ArrowRight aria-hidden="true" />}
          {sending ? '正在发送…' : verifying ? '正在验证…' : codeSent ? (registering ? '验证并注册' : '验证并登录') : '发送验证码'}
        </button>
      </form>
      <footer className="workbench-login-dialog__actions">
        <button type="button" className="workbench-control" onClick={switchMode} disabled={busy}>{registering ? '返回登录' : '新用户注册'}</button>
        {codeSent && <button type="button" className="workbench-control" onClick={() => void onSend()} disabled={busy}>重新发送验证码</button>}
      </footer>
    </>}
  </dialog>;
}
