import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowLeft, Check, RefreshCw, UserPlus, X } from 'lucide-react';
import type { CloudAccountSummary, EnterpriseValidity } from '../../../types/license';
import { enterpriseValidity, useEnterpriseClock } from './enterpriseValidity';
import './enterpriseDialog.css';

type Enterprise = NonNullable<CloudAccountSummary['enterprise']>;
type Member = {
  id: string; email: string | null; username?: string | null; displayName: string | null; joined: boolean;
  allocatedCredits: string; consumedCredits: string; availableCredits: string; reservedCredits: string;
};
type Panel = EnterpriseValidity & { name: string; seatLimit: number; availableCredits: string; members: Member[] };
type Entry = {
  id: string; type: 'RESERVE' | 'RELEASE' | 'CHARGE' | 'REFUND' | 'ADJUSTMENT';
  amount: string; balanceAfter: string; model?: string; createdAt: string;
};
type Ledger = { items: Entry[]; nextCursor: string | null };
type Action = Record<string, unknown>;
const execute = <T,>(userId: string, action?: Action) => invoke<T>('enterprise_account', { userId, action: action ?? null });
const credits = (raw: string) => {
  const [whole, fraction = ''] = raw.split('.');
  const decimal = fraction.replace(/0+$/, '');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (decimal ? '.' + decimal : '');
};
const label = (entry: Entry) => entry.type === 'ADJUSTMENT' ? (entry.amount.startsWith('-') ? '收回' : '分配')
  : ({ RESERVE: '预留', RELEASE: '释放预留', CHARGE: '实际消费', REFUND: '退款' })[entry.type];
const report = (error: unknown) => String(error).replace(/^(?:Error: )?[a-z_]+: /, '').slice(0, 180);
const memberAccount = (member: Member) => member.username || member.email || member.displayName || '未命名成员';

function createError(error: unknown) {
  // Do not expose raw transport errors for a request containing credentials.
  const reason = String(error);
  if (reason.includes('已到期') || reason.includes('enterprise_expired')) return '企业账号已到期，无法创建子账号。';
  if (reason.includes('名额已满')) return '子账号名额已满，请返回并刷新企业管理。';
  if (reason.includes('账号名已被使用')) return '该企业账号名已被使用，请更换账号名。';
  if (reason.includes('仅企业主')) return '仅企业主可以管理子账号。';
  if (reason.includes('rate_limit_exceeded')) return '请求过于频繁，请稍后再试。';
  if (reason.includes('account_unauthorized')) return '登录已过期，请重新登录。';
  if (reason.includes('invalid_request')) return '请检查账号、显示名和密码格式。';
  return '未能确认创建结果，请返回并刷新成员列表。';
}

function CreateSubaccount({ cancel, create, busy, expired }: {
  cancel: () => void;
  create: (details: { username: string; password: string; displayName?: string }) => void;
  busy: boolean;
  expired: boolean;
}) {
  const [error, setError] = useState('');
  return <form className="enterprise-dialog__create" autoComplete="off" onInput={() => setError('')}
    onSubmit={event => {
      event.preventDefault();
      if (busy || expired) return;
      const fields = new FormData(event.currentTarget);
      const username = String(fields.get('username') ?? '').trim().toLowerCase();
      const displayName = String(fields.get('displayName') ?? '').trim();
      const password = String(fields.get('password') ?? '');
      if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) return setError('请输入 3–32 位账号，以字母或数字开头。');
      if (displayName && [...displayName].length < 2) return setError('显示名需 2–32 个字符，也可留空。');
      if (!password.trim() || password.length < 8) return setError('密码需 8–128 个字符，不能全为空格。');
      if (password !== fields.get('confirmPassword')) return setError('两次输入的密码不一致。');
      event.currentTarget.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach(field => { field.value = ''; });
      create({ username, password, ...(displayName && { displayName }) });
    }}>
    <p>成员选择“子账号登录”后，使用账号和密码登录，无需邮箱。每个子账号占用 1 个名额。</p>
    <label>账号
      <input required autoFocus name="username" maxLength={32} spellCheck={false} autoCapitalize="none" aria-describedby="enterprise-username-hint"
        placeholder="3–32 位，字母或数字开头" />
    </label>
    <p id="enterprise-username-hint" className="enterprise-dialog__hint">支持英文字母、数字、点、下划线和短横线，不区分大小写。</p>
    <label>显示名（选填）<input name="displayName" maxLength={32} placeholder="成员姓名或昵称" /></label>
    <label>密码<input required type="password" name="password" maxLength={128} autoComplete="new-password"
      placeholder="8–128 个字符" /></label>
    <label>确认密码<input required type="password" name="confirmPassword" maxLength={128} autoComplete="new-password"
      placeholder="再次输入密码" /></label>
    {error && <p className="enterprise-dialog__validation" role="alert">{error}</p>}
    <div className="workbench-dialog__actions">
      <button type="button" className="workbench-control workbench-control--outlined" onClick={cancel}>取消</button>
      <button type="submit" disabled={expired} className="workbench-control workbench-control--primary">{busy ? '正在创建…' : '确认创建'}</button>
    </div>
  </form>;
}

export function EnterpriseDialog({ enterprise, personal, refresh, close }: {
  enterprise: Enterprise;
  personal: string;
  refresh: (silent: boolean) => Promise<CloudAccountSummary>;
  close: () => void;
}) {
  const { userId, owner, memberships, selectedMemberId } = enterprise;
  const hasOwner = Boolean(owner);
  const ref = useRef<HTMLDialogElement>(null);
  const [panel, setPanel] = useState<Panel>();
  const company = panel?.expiresAt !== undefined || panel?.expired !== undefined ? panel : owner;
  const now = useEnterpriseClock([company, ...memberships]);
  const validity = enterpriseValidity(company, now);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [email, setEmail] = useState('');
  const [creating, setCreating] = useState(false);
  const [createdUsername, setCreatedUsername] = useState('');
  const createdRow = useRef<HTMLTableRowElement>(null);
  const [transfer, setTransfer] = useState<{ member: Member; direction: 'allocate' | 'reclaim' }>();
  const [amount, setAmount] = useState('');
  const transferKey = useRef('');
  const [history, setHistory] = useState<{ id: string; name: string; page: Ledger }>();
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'team' | 'billing'>(owner ? 'team' : 'billing');
  const [reload, setReload] = useState(0);
  const [ask, setAsk] = useState(false);
  const lock = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (!hasOwner) return;
    let live = true;
    execute<Panel>(userId).then(data => { if (live) setPanel(data); })
      .catch(error => { if (live) setMessage(report(error)); });
    return () => { live = false; };
  }, [userId, hasOwner, reload]);
  useLayoutEffect(() => {
    if (createdUsername && panel) {
      createdRow.current?.scrollIntoView({ block: 'nearest' });
      setCreatedUsername('');
    }
  }, [panel, createdUsername]);

  async function perform(fn: () => Promise<void>, describeError = report) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage('');
    try { await fn(); }
    catch (e) { setMessage(describeError(e)); }
    finally { lock.current = false; setBusy(false); }
  }
  const change = (action: Action, success: string) => perform(async () => {
    await execute(userId, action);
    if (action.action === 'create') { setCreating(false); setQuery(''); setCreatedUsername(String(action.username)); }
    setTransfer(undefined);
    setEmail('');
    setAsk(false);
    setMessage(success);
    if (owner) { setPanel(undefined); setReload(value => value + 1); }
    try {
      let latest = await refresh(true);
      if (action.action === 'select' && latest.enterprise?.selectedMemberId !== action.memberId) {
        latest = await refresh(true);
        if (latest.enterprise?.selectedMemberId !== action.memberId) throw new Error();
      }
    } catch { setMessage('操作已提交，请刷新确认最新额度。'); }
  }, action.action === 'create' ? createError : report);
  const ledger = (id: string, name: string, cursor?: string) => perform(async () => {
    const page = await execute<Ledger>(userId, { action: 'ledger', memberId: id, cursor });
    if (cursor && history) page.items = [...history.page.items, ...page.items];
    setHistory({ id, name, page });
  });
  const back = () => { setCreating(false); setHistory(undefined); setTransfer(undefined); setMessage(''); setAsk(false); };
  const showBack = Boolean(history || transfer || creating);
  const goBack = showBack ? back : close;
  const allocating = transfer?.direction === 'allocate';
  const title = creating ? '创建子账号' : history ? '企业积分明细' : transfer ? (allocating ? '分配额度' : '收回额度')
    : mode === 'team' ? '企业管理' : '选择扣款额度';
  const members = panel?.members.filter(m => [m.username, m.email, m.displayName].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const seatsFull = !panel || panel.members.length >= panel.seatLimit;
  return <dialog ref={ref} className="workbench-dialog enterprise-dialog" aria-labelledby="enterprise-title" data-no-drag
    onCancel={event => { event.preventDefault(); if (!busy) goBack(); }} onKeyDown={event => event.stopPropagation()}
    onPointerDown={event => event.stopPropagation()}>
    <div className="enterprise-dialog__header workbench-dialog__header">
      {showBack && <button disabled={busy} onClick={back} aria-label="返回"><ArrowLeft /></button>}
      <h3 id="enterprise-title">{title}</h3>
      {!showBack && <>
        {owner && memberships.length > 0 && <button disabled={busy} onClick={() => { setMode(mode === 'team' ? 'billing' : 'team'); setMessage(''); }}>
          {mode === 'team' ? '切换额度' : '企业管理'}
        </button>}
        <button disabled={busy} aria-label="刷新额度" onClick={() => void perform(async () => {
          await refresh(true); setReload(value => value + 1);
        })}><RefreshCw /></button>
      </>}
      <button onClick={close} disabled={busy} aria-label="关闭"><X /></button>
    </div>
    <fieldset disabled={busy} className="enterprise-dialog__body" onInput={() => { if (creating) setMessage(''); }}>
      {(creating || allocating) && validity.expired && <p role="alert">企业账号已到期，请联系平台续期。</p>}
      {creating ? <CreateSubaccount busy={busy} expired={validity.expired} cancel={back} create={details => {
        void change({ action: 'create', ...details }, '已创建 ' + details.username + '。请分配额度，并告知成员选择“子账号登录”。');
      }} /> : history ? <>
        <p>{history.name} · 仅显示企业积分，预留不计入实际消费。</p>
        <div className="enterprise-dialog__scroll">
          <table><thead><tr><th>时间</th><th>类型</th><th>模型</th><th>积分</th><th>可用余额</th></tr></thead>
            <tbody>{history.page.items.map(row => <tr key={row.id}>
              <td>{new Date(row.createdAt).toLocaleString('zh-CN', { hour12: false })}</td><td>{label(row)}</td>
              <td>{row.model || '—'}</td><td>{credits(row.amount)}</td><td>{credits(row.balanceAfter)}</td>
            </tr>)}</tbody>
          </table>
          {!history.page.items.length && <p>暂无企业积分记录</p>}
          {history.page.nextCursor && <button className="workbench-control workbench-control--outlined"
            onClick={() => void ledger(history.id, history.name, history.page.nextCursor!)}>加载更多</button>}
        </div>
      </> : transfer ? <form onSubmit={event => {
        event.preventDefault();
        if (allocating && validity.expired) return;
        if (!ask) { setAsk(true); return; }
        void change({ action: 'transfer', memberId: transfer.member.id, amount, direction: transfer.direction,
          operationId: transferKey.current }, allocating ? '已分配额度' : '已收回额度');
      }}>
        <strong>{memberAccount(transfer.member)}</strong>
        <p>{allocating ? '从你的个人可用积分划拨，当前可分配 ' + credits(panel!.availableCredits)
          : '积分将退回你的个人账户，当前可收回 ' + credits(transfer.member.availableCredits)} 积分。</p>
        <label>积分数量<input autoFocus required inputMode="decimal" placeholder="输入积分数量" value={amount}
          onChange={e => { setAmount(e.target.value.trim()); setAsk(false); transferKey.current = crypto.randomUUID(); }} /></label>
        {ask && <p>确认{allocating ? '分配' : '收回'} {credits(amount)} 积分？</p>}
        <div className="workbench-dialog__actions">
          <button type="button" className="workbench-control workbench-control--outlined" onClick={back}>取消</button>
          <button type="submit" className="workbench-control workbench-control--primary"
            disabled={(allocating && validity.expired) || !/^(0|[1-9]\d{0,15})(\.\d{1,6})?$/.test(amount) || Number(amount) <= 0}>
            {ask ? '确认' + (allocating ? '分配' : '收回') : '下一步'}</button>
        </div>
      </form> : mode === 'team' ? <>
        <div className="enterprise-dialog__summary"><strong>{owner?.name}</strong>
          {panel && <span>子账号名额 <b>{panel.members.length} / {panel.seatLimit}</b></span>}
          {!validity.expired && <span>可分配积分 <b>{panel ? credits(panel.availableCredits) : '—'}</b></span>}</div>
        {validity.label && <p>企业账号{validity.label}{validity.expired && '。仍可收回未使用的积分和查看明细。'}</p>}
        <form className="enterprise-dialog__invite" onSubmit={event => {
          event.preventDefault();
          if (!validity.expired && !seatsFull) void change({ action: 'invite', email: email.trim() }, '邀请已发送，对方可在账号菜单中接受。');
        }}>
          <input type="email" disabled={validity.expired} required maxLength={254} placeholder="输入已注册的邮箱" aria-label="子账号邮箱"
            value={email} onChange={event => setEmail(event.target.value)} />
          <button type="submit" className="workbench-control workbench-control--outlined"
            disabled={validity.expired || seatsFull || !email.trim()}>邀请成员</button>
          <button type="button" className="workbench-control workbench-control--primary" disabled={validity.expired || seatsFull}
            onClick={() => { setMessage(''); setCreating(true); }}><UserPlus aria-hidden="true" />创建子账号</button>
        </form>
        {panel && <>
          {!validity.expired && seatsFull && <p>子账号名额已满，待接受的邀请也占用名额。可撤回邀请或联系平台调整上限。</p>}
          {panel.members.length > 5 && <input type="search" placeholder="搜索账号、显示名或邮箱" value={query} onChange={e => setQuery(e.target.value)} />}
          <div className="enterprise-dialog__scroll">
            <table><thead><tr><th>子账号</th><th>已分配</th><th>已消费</th><th>预留中</th><th>可用</th><th>操作</th></tr></thead>
              <tbody>{members?.map(member => <tr key={member.id} ref={member.username === createdUsername ? createdRow : undefined}>
                <td>{member.displayName && member.displayName !== memberAccount(member) && <strong>{member.displayName}</strong>}
                  <span>{memberAccount(member)}</span></td>
                {member.joined ? <>
                  <td>{credits(member.allocatedCredits)}</td><td>{credits(member.consumedCredits)}</td>
                  <td>{credits(member.reservedCredits)}</td><td>{credits(member.availableCredits)}</td>
                  <td>{(['allocate', 'reclaim'] as const).map(direction => <button key={direction} className="workbench-control"
                    disabled={direction === 'allocate' ? validity.expired : !Number(member.availableCredits)} onClick={() => {
                      transferKey.current = crypto.randomUUID(); setTransfer({ member, direction }); setAmount(''); setAsk(false); setMessage('');
                    }}>{direction === 'allocate' ? '分配' : '收回'}</button>)}
                    <button className="workbench-control" onClick={() => void ledger(member.id, memberAccount(member))}>明细</button></td>
                </> : <td colSpan={5}>等待接受邀请 <button className="workbench-control"
                  onClick={() => void change({ action: 'withdraw', memberId: member.id }, '已撤回邀请，名额已释放。')}>撤回邀请</button></td>}
              </tr>)}</tbody>
            </table>
            {!members?.length && <p>{query ? '未找到成员' : validity.expired ? '暂无子账号' : '还没有子账号，可直接创建或邀请已有邮箱账号。'}</p>}
          </div>
          {!validity.expired && <p>分配会扣减你的可用积分。只能收回成员未使用、未预留的部分。</p>}
        </>}
        {!panel && !message && <p>正在读取企业额度…</p>}
      </> : <>
        <p>仅影响本设备后续提交的请求。余额不足时不会切换到其他账户。</p>
        {[{ id: null, name: '个人额度', joined: true, availableCredits: personal }, ...memberships].map(m => {
          const term = enterpriseValidity(m.id === null ? null : m, now);
          return <div className="enterprise-dialog__choice" key={m.id ?? 'personal'}>
            <div><strong>{m.name}</strong>
              {term.label && <p>{term.label}</p>}
              <p>{m.joined ? (term.expired ? '剩余 ' : '可用 ') + credits(m.availableCredits) + ' 积分' : '邀请你加入企业'}</p>
            </div>
            {m.joined ? <>
              {m.id && <button className="workbench-control" onClick={() => void ledger(m.id, m.name)}>明细</button>}
              {m.id === selectedMemberId ? (term.expired ? <span>暂停使用</span> : <span><Check />使用中</span>) :
                <button disabled={term.expired} className="workbench-control workbench-control--outlined" onClick={() =>
                  void change({ action: 'select', memberId: m.id }, '本设备已切换至' + m.name)}>使用此额度</button>}
            </> : <>
              <button className="workbench-control" onClick={() => void change({ action: 'respond', memberId: m.id, accept: false }, '已拒绝邀请')}>拒绝</button>
              <button disabled={term.expired} className="workbench-control workbench-control--primary" onClick={() =>
                void change({ action: 'respond', memberId: m.id, accept: true }, '已加入企业，请选择要使用的额度。')}>接受邀请</button>
            </>}
          </div>;
        })}
      </>}
    </fieldset>
    {message && <p className="enterprise-dialog__message" role="status">{message}</p>}
  </dialog>;
}
