import { invoke } from '@tauri-apps/api/core';
import { useChatLinkNavigation } from './chatLinkNavigation';
import { GitBranch, GitPullRequest } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

type Worktree = { source: string; original: string; checkout: string; branch: string; applied?: boolean };
type Review = { number: number; title: string; state: string; reviewDecision: string; mergeStateStatus: string; url: string; isDraft: boolean };
const stateLabels: Record<string, string> = { OPEN: '开放', MERGED: '已合并', CLOSED: '已关闭' };
const reviewLabels: Record<string, string> = { APPROVED: '已批准', CHANGES_REQUESTED: '要求修改', REVIEW_REQUIRED: '待评审' };
export function ChatProjectGit({ conversationId, projectPath, writable, busy, bind }: {
  conversationId: string; projectPath: string; writable: boolean; busy: boolean; bind: (path: string) => Promise<void>;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const placeMenu = () => {
    const anchor = menu.current;
    const panel = popup.current;
    if (!anchor?.open || !panel) return;
    const { left, top, bottom } = anchor.getBoundingClientRect();
    const edge = 8;
    const gap = 4;
    const below = window.innerHeight - edge - bottom - gap;
    const above = top - edge - gap;
    const placeAbove = panel.scrollHeight > below && above > below;
    const targetLeft = Math.max(edge, Math.min(left, window.innerWidth - edge - panel.offsetWidth));
    panel.style.setProperty('--git-menu-offset', (targetLeft - left) + 'px');
    panel.style.setProperty('--git-menu-space', Math.max(48, placeAbove ? above : below) + 'px');
    panel.dataset.side = placeAbove ? 'above' : 'below';
  };
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.open = false;
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('resize', placeMenu);
    const observer = new ResizeObserver(placeMenu);
    if (popup.current) observer.observe(popup.current);
    return () => {
      observer.disconnect();
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('resize', placeMenu);
    };
  }, []);
  const openLink = useChatLinkNavigation();
  const [tree, setTree] = useState<Worktree | null>();
  const [reviews, setReviews] = useState<Review[]>();
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const request = <T,>(operation: string) => invoke<T>('desktop_harness_capability', { conversationId, request: { operation } });
  const act = async (task: () => Promise<void>) => {
    setPending(true); setResult(''); setError('');
    try { await task(); }
    catch (reason) { setError(String(reason)); }
    finally { setPending(false); }
  };
  const inside = tree?.checkout === projectPath;
  return <details ref={menu} className="chat-workspace-picker chat-project-git" onToggle={event => {
    if (!event.currentTarget.open) return;
    placeMenu();
    if (tree === undefined) void act(async () => setTree(await request('worktree_status')));
  }} onKeyDown={event => {
    if (event.key !== 'Escape' || !event.currentTarget.open) return;
    event.stopPropagation();
    event.currentTarget.open = false;
    event.currentTarget.querySelector('summary')?.focus();
  }}>
    <summary><GitBranch size={14} /> Git</summary>
    <div ref={popup} className="chat-workspace-menu chat-project-git__menu">
      <strong>独立工作树</strong>
      {tree && <small title={tree.checkout}>{tree.branch}{inside ? ' · 当前工作区' : ''}</small>}
      {!tree && <button type="button" disabled={!writable || busy || pending} onClick={() => void act(async () => {
        const created = await request<Worktree>('worktree_create');
        setTree(created); await bind(created.checkout);
      })}>从当前提交新建并进入</button>}
      {tree && !inside && <button type="button" disabled={busy || pending} onClick={() => void act(() => bind(tree.checkout))}>进入工作树</button>}
      {tree && inside && <>
        <button type="button" disabled={busy || pending} onClick={() => void act(() => bind(tree.original))}>返回原项目</button>
        <button type="button" disabled={!writable || busy || pending} onClick={() => void act(async () => {
          const returned = await request<Worktree>('worktree_collect');
          if (returned.applied) { await bind(returned.original); setResult('已收回改动。工作树与分支已保留。'); }
          else setResult('工作树暂无改动可收回。');
        })}>检查冲突并收回改动</button>
      </>}
      <button type="button" disabled={pending} onClick={() => void act(async () => setReviews(await request('forge_list')))}>
        <GitPullRequest size={14} />{reviews ? '刷新 GitHub 评审' : '查看 GitHub 评审'}
      </button>
      {reviews?.length === 0 && <small>仓库暂无评审请求。</small>}
      {reviews && <div className="chat-project-git__reviews">{reviews.map(row =>
        <button type="button" key={row.number} title={row.title} onClick={() => openLink(row.url)}>
          <span>#{row.number} {row.title}<small>{row.isDraft ? '草稿' : (stateLabels[row.state] ?? row.state)}
            {row.reviewDecision ? ' · ' + (reviewLabels[row.reviewDecision] ?? row.reviewDecision) : ''}</small></span>
        </button>
      )}</div>}
      {pending && <small role="status">正在读取 Git 状态…</small>}
      {result && <small role="status">{result}</small>}
      {error && <small role="alert">{error}</small>}
    </div>
  </details>;
}
