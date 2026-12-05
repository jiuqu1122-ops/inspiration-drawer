import { invoke } from '@tauri-apps/api/core';
import { ArrowLeft, ArrowUpRight, FileCode2, FileText, Folder, FolderOpen, Globe2, Presentation, Search, TerminalSquare, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChatGeneratedFile } from '../model/chatTypes';
import type { ChatHtmlArtifact } from '../html/chatHtmlArtifacts';
import type { WorkspacePermission } from '../runtime/chatWorkspace';
import { parseChatBrowserAddress } from '../runtime/chatBrowserAddress';
import { chatBrowserBookmarkLabel } from '../storage/chatBrowserBookmarks';
import { projectSearch, type ProjectFilePreview, type ProjectSearchMode, type ProjectSearchPage } from '../tools/chatProjectSearch';
import { canPreviewChatDocument, type ChatDocumentSource } from './ChatDocumentPreview';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import type { BrowserBookmarks, WorkspaceCode } from './ChatWorkbenchPreview';
import { ChatHarnessWorkspaceActions } from './ChatHarnessWorkspaceActions';
import { ChatWorkbenchTerminal } from './ChatWorkbenchTerminal';
import { ChatModelTerminals } from './ChatModelTerminals';
import { ChatProjectServices } from './ChatProjectServices';
import type { NativePluginAction } from '../../drawer/drawerNativeExtensions';

const pageSource = '<!doctype html>\n<html lang="zh-CN">\n<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>新页面</title></head>\n<body><main><h1>新页面</h1></main></body>\n</html>';

function WorkspaceBookmarks({ bookmarks, onOpenUrl, allowEmpty = false }: {
  bookmarks: BrowserBookmarks;
  onOpenUrl: (url: string) => void;
  allowEmpty?: boolean;
}) {
  if (!allowEmpty && !bookmarks.urls.length) return null;

  const title = allowEmpty ? '常用网址' : '常用网页';
  return <section className="chat-workspace-bookmarks" aria-label={title}>
    <header className="chat-workspace-home__heading"><h2>{title}</h2></header>
    {bookmarks.urls.length ? <ul>
      {bookmarks.urls.map(url => {
        const label = chatBrowserBookmarkLabel(url);
        return <li key={url}>
          <button type="button" title={url} onClick={() => onOpenUrl(url)}><Globe2 size={14} /><span>{label}</span></button>
          <button type="button" aria-label={`取消收藏 ${label}`} title="取消收藏" onClick={() => bookmarks.remove(url)}><X size={13} /></button>
        </li>;
      })}
    </ul> : <p>打开网页后，点击地址栏星标即可收藏。</p>}
  </section>;
}

export function ChatBrowserStartPage({ bookmarks, onOpenUrl }: {
  bookmarks: BrowserBookmarks;
  onOpenUrl: (url: string) => void;
}) {
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  return <section className="chat-workspace-home chat-browser-start" aria-label="浏览器新标签页">
    <form className="chat-workspace-home__search" onSubmit={event => {
      event.preventDefault();
      try {
        const url = parseChatBrowserAddress(address);
        if (!url) return;
        setAddress('');
        setError('');
        onOpenUrl(url);
      } catch { setError('请输入有效的网址'); }
    }}>
      <Search size={16} aria-hidden="true" />
      <input aria-label="输入网址" placeholder="输入网址" autoComplete="off" spellCheck={false} value={address}
        onChange={event => { setAddress(event.currentTarget.value); setError(''); }} />
      {address.trim() && <button type="submit" aria-label="打开输入的地址"><ArrowUpRight size={15} /></button>}
    </form>
    {error && <p className="chat-workspace-home__error" role="status">{error}</p>}
    <WorkspaceBookmarks bookmarks={bookmarks} onOpenUrl={onOpenUrl} allowEmpty />
  </section>;
}

type WorkspaceHomeProps = {
  nativeActions?: NativePluginAction[];
  conversationId: string;
  projectPath: string;
  permission: WorkspacePermission;
  planning: boolean;
  initialQuery: string;
  onChooseProject: () => void;
  onCreateSession: () => Promise<string>;
  onPreviewPage: (artifact: ChatHtmlArtifact) => void;
  onPreviewDocument?: (source: ChatDocumentSource) => void;
  onReferenceFile: (path: string) => void;
  onOpenUrl: (url: string) => void;
  onOpenCode: (code: WorkspaceCode) => void;
  bookmarks: BrowserBookmarks;
};

export function ChatWorkspaceHome(props: WorkspaceHomeProps) {
  // Synchronously drop results, previews and pending callbacks on rebind (also
  // when the same conversation selects a different directory).
  return <WorkspaceHomeBody key={JSON.stringify([props.conversationId, props.projectPath])} {...props} />;
}
function WorkspaceHomeBody({ conversationId, projectPath, permission, planning, initialQuery, onChooseProject, onCreateSession, onPreviewPage, onPreviewDocument, onReferenceFile, onOpenUrl, onOpenCode, bookmarks, nativeActions }: WorkspaceHomeProps) {
  const [mode, setMode] = useState<ProjectSearchMode | 'open'>(projectPath ? 'files' : 'open');
  const [search, setSearch] = useState<{ query: string; page: ProjectSearchPage }>();
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [directory, setDirectory] = useState('');
  const [listing, setListing] = useState<ProjectSearchPage>();
  const [listError, setListError] = useState('');
  const [inspected, setInspected] = useState<(ProjectFilePreview & { atLine?: number; excerpt?: string })>();
  const [terminal, setTerminal] = useState(false);
  const [showServices, setShowServices] = useState(false);
  const [creating, setCreating] = useState(false);
  const [presentation, setPresentation] = useState<{ file: ChatGeneratedFile; conversationId: string }>();
  const [error, setError] = useState('');
  const generation = useRef(0);
  const resetResults = () => {
    generation.current++;
    setBusy(false); setSearch(undefined); setInspected(undefined); setError('');
  };
  useEffect(() => { setQuery(initialQuery); resetResults(); }, [initialQuery]);
  useEffect(() => {
    if (!projectPath || !conversationId) return;
    let current = true;
    setListing(undefined); setListError('');
    void projectSearch(conversationId, { mode: 'list', path: directory || '.' }).then(page => {
      if (current) setListing(page);
    }).catch(reason => { if (current) setListError(String(reason)); });
    return () => { current = false; };
  }, [projectPath, conversationId, directory]);

  const changeDirectory = (path: string) => {
    resetResults(); setListing(undefined); setListError(''); setDirectory(path); setQuery('');
  };
  const openProjectFile = async (path: string, atLine?: number) => {
    const token = ++generation.current;
    setError('');
    const name = path.split(/[\\/]/u).pop() || path;
    if (canPreviewChatDocument(name) && (onPreviewDocument || /\.(?:pdf|docx|pptx?)$/iu.test(name))) {
      setBusy(false);
      setInspected(undefined);
      if (onPreviewDocument) onPreviewDocument({ kind: 'project', path, name });
      else setError('当前工作区无法预览此文档');
      return;
    }
    setBusy(true);
    try {
      const file = await projectSearch(conversationId, { mode: 'read', path });
      if (generation.current !== token) return;
      if (atLine !== undefined) {
        const lines = file.content.split(/\r\n|[\n\r]/u), start = Math.max(0, atLine - 3);
        // Recheck: the file can change between search and click.
        const excerpt = lines[atLine - 1]?.includes(query) ? lines.slice(start, atLine + 2)
          .map((value, index) => `${start + index + 1}: ${value}`).join('\n') : undefined;
        setInspected({ ...file, atLine, excerpt });
      } else setInspected(file);
    } catch (reason) { if (generation.current === token) setError(String(reason)); }
    finally { if (generation.current === token) setBusy(false); }
  };
  const find = async (mode: ProjectSearchMode) => {
    if (!projectPath || !query.trim()) return;
    resetResults();
    const token = generation.current;
    setBusy(true);
    try {
      const page = await projectSearch(conversationId, { mode, query, path: directory || '.' });
      if (generation.current === token) setSearch({ query, page });
    } catch (reason) { if (generation.current === token) setError(String(reason)); }
    finally { if (generation.current === token) setBusy(false); }
  };
  const showPage = (file: WorkspaceCode) => onPreviewPage({ id: crypto.randomUUID(), messageId: '', name: file.path, source: file.content, streaming: false });
  const pickFile = async () => {
    setError('');
    try {
      const file = await invoke<WorkspaceCode | null>('workbench_pick_preview_file');
      if (!file) return;
      if (/\.html?$/i.test(file.path) && !file.truncated) showPage(file);
      else onOpenCode(file);
    } catch (reason) { setError(String(reason)); }
  };
  const openTarget = () => {
    const text = query.trim();
    if (!text) return;
    const explicitWeb = /^https?:\/\//i.test(text) || /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/#?]|$)/i.test(text);
    // In a project, e.g. config.yaml is a filename, not a hostname to visit.
    if (projectPath && !explicitWeb) { void openProjectFile(text); return; }
    try { const url = parseChatBrowserAddress(text); if (url) onOpenUrl(url); }
    catch { setError('请输入有效的 http(s) 网址'); }
  };
  const createDocument = async (format: 'html' | 'pptx') => {
    setCreating(true);
    setError('');
    try {
      const id = conversationId || await onCreateSession();
      const request = format === 'html' ? { fileName: '新页面.html', content: pageSource }
        : { fileName: '新演示文稿.pptx', presentation: { title: '新演示文稿', slides: [{ layout: 'cover', title: '新演示文稿' }] } };
      const { files } = await invoke<{ files: ChatGeneratedFile[] }>('chat_create_file', { request: { conversationId: id, format, ...request } });
      const file = files[0];
      if (!file) throw new Error('未能创建文件');
      if (format === 'html') onPreviewPage({ id: file.id, messageId: '', name: file.name, source: pageSource, streaming: false, file });
      else setPresentation({ file, conversationId: id });
    } catch (reason) { setError(String(reason)); }
    finally { setCreating(false); }
  };
  const page = search?.page ?? listing;
  const label = mode === 'text' ? '查找项目文件内容（区分大小写）' : mode === 'files' ? '查找项目文件名或相对路径' : '打开项目相对路径或网址';
  return <section className="chat-workspace-home" data-start-page={!terminal && !showServices && !projectPath} aria-label="工作区文件和工具">
    {showServices ? <>
      <header className="chat-workspace-home__heading"><button type="button" onClick={() => setShowServices(false)} aria-label="返回工作区"><ArrowLeft size={15} /></button><h2>项目服务</h2></header>
      {!projectPath ? <button type="button" onClick={onChooseProject}>选择项目文件夹</button>
        : <ChatProjectServices conversationId={conversationId} projectPath={projectPath} directory={directory} allowStart={!!conversationId && permission === 'full' && !planning} />}
    </> : terminal ? <>
      <header className="chat-workspace-home__heading"><button type="button" onClick={() => setTerminal(false)} aria-label="返回工作区"><ArrowLeft size={15} /></button><h2>项目终端</h2></header>
      {!projectPath ? <button type="button" onClick={onChooseProject}>选择项目文件夹</button>
        : permission !== 'full' || planning ? <p>执行 PowerShell 命令需要完全权限。计划模式下可查看文件。</p>
          : <><ChatModelTerminals key={`${conversationId}:${projectPath}`} conversationId={conversationId} />
            <ChatWorkbenchTerminal key={projectPath} conversationId={conversationId} directory={directory} /></>}
    </> : <>
      <form className="chat-workspace-home__search" onSubmit={event => {
        event.preventDefault(); if (busy) return;
        if (mode === 'open') openTarget(); else void find(mode);
      }}>
        <Search size={16} aria-hidden="true" />
        {projectPath && <select aria-label="项目查找方式" value={mode} onChange={event => {
          resetResults(); setMode(event.currentTarget.value as typeof mode);
        }}>
          <option value="files">文件名</option><option value="text">文件内容</option><option value="open">路径或网址</option>
        </select>}
        <input aria-label={label} placeholder={!projectPath ? '输入网址' : mode === 'open' ? label : `${label}，回车搜索`} autoComplete="off" spellCheck={false} value={query}
          onChange={event => { resetResults(); setQuery(event.currentTarget.value); }} />
        {query.trim() && <button type="submit" disabled={busy} aria-label={mode === 'open' ? '打开输入的地址' : '搜索当前目录及子目录'}><ArrowUpRight size={15} /></button>}
        {!projectPath && <button type="button" onClick={() => void pickFile()} aria-label="打开网页或代码文件" title="打开网页或代码文件"><FolderOpen size={14} /></button>}
      </form>
      <div className="chat-workspace-home__actions" aria-label="工作区工具">
        <button type="button" onClick={() => { setError(''); setTerminal(true); }}><TerminalSquare size={15} />终端</button>
        <button type="button" onClick={() => setShowServices(true)}><TerminalSquare size={15} />项目服务</button>
        <button type="button" disabled={creating} onClick={() => void createDocument('html')}><FileCode2 size={15} />新建页面</button>
        <button type="button" disabled={creating} onClick={() => void createDocument('pptx')}><Presentation size={15} />新建演示文稿</button>
      </div>
      {nativeActions?.length ? <div className="chat-workspace-home__actions" aria-label="插件操作">
        {nativeActions.map(action => <button type="button" key={action.id} title={action.plugin} onClick={action.run}>{action.label}</button>)}
      </div> : null}
      {conversationId && <ChatHarnessWorkspaceActions key={`${conversationId}:${projectPath}`} conversationId={conversationId} project={projectPath} onReference={onReferenceFile} />}
      <WorkspaceBookmarks bookmarks={bookmarks} onOpenUrl={onOpenUrl} />
      {presentation && <ChatGeneratedFileCard file={presentation.file} conversationId={presentation.conversationId} />}
      {projectPath ? <>
        <header className="chat-workspace-home__heading">
          {directory && <button type="button" aria-label="上一级目录" onClick={() => changeDirectory(directory.split('/').slice(0, -1).join('/'))}><ArrowLeft size={14} /></button>}
          <h2>{directory || '项目文件'}</h2>
          {search && <button type="button" onClick={() => { resetResults(); setQuery(''); }}>清除搜索</button>}
        </header>
        {inspected ? <div className="chat-workspace-file">
          <div><button type="button" onClick={() => setInspected(undefined)}><ArrowLeft size={14} />{search ? '返回搜索结果' : '文件列表'}</button>
            {/\.html?$/i.test(inspected.path) && !inspected.truncated && <button type="button" onClick={() => showPage(inspected)}>预览网页</button>}
            <button type="button" onClick={() => onOpenCode(inspected)}>打开代码</button>
            <button type="button" onClick={() => onReferenceFile(inspected.path)}>在对话中引用</button></div>
          <p>{inspected.path}{inspected.atLine !== undefined && (inspected.excerpt ? `:${inspected.atLine} · 匹配行上下文` : ' · 匹配行已变更，显示当前文件')}{inspected.truncated && ' · 预览已截断'}</p><pre>{inspected.excerpt ?? inspected.content}</pre>
        </div> : <div className="chat-workspace-home__files">
          {busy && <p role="status">正在读取项目…</p>}
          {search && <p role="status">“{search.query}” · {page?.matches.length} 项结果</p>}
          {page?.matches.map(hit => {
            const folder = hit.type === 'directory';
            const Icon = folder ? Folder : FileText;
            const name = search ? hit.path : hit.path.split('/').pop();
            return <button type="button" key={JSON.stringify([hit.path, hit.line])} title={hit.preview ?? hit.path}
              onClick={() => folder ? changeDirectory(hit.path) : void openProjectFile(hit.path, hit.line)}>
              <Icon size={14} /><span>{name}{hit.line !== undefined && `:${hit.line} · ${hit.preview}`}</span></button>;
          })}
          {page && !page.matches.length && <p>{search ? '已检查的项目项中没有匹配。' : '没有可浏览的项目项。'}</p>}
          {page?.truncated && <small>已达到搜索上限，仅显示部分结果；可进入子目录缩小范围。</small>}
          {Boolean(page?.stats.skipped) && <small>另有 {page?.stats.skipped} 项未检查（链接、不可读项或大小限制等）。</small>}
          {mode !== 'open' && <small>仅查当前项目目录及子目录，忽略隐藏项与常见依赖、构建目录。内容按原文逐行匹配，限 UTF-8、每文件 128 KiB。</small>}
          {!search && listError && <p className="chat-workspace-home__error" role="status">{listError}</p>}
        </div>}
      </> : <button type="button" className="chat-workspace-home__choose" onClick={onChooseProject}><Folder size={15} />选择项目文件夹</button>}
    </>}
    {error && <p className="chat-workspace-home__error" role="status">{error}</p>}
  </section>;
}
