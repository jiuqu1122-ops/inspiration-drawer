import { Braces, FileImage, FileText, Globe2, Maximize2, Minimize2, Minus, PanelRightClose, Plus, X } from 'lucide-react';
import { useCallback, useImperativeHandle, useLayoutEffect, useReducer, useRef, useState, type ReactNode, type Ref } from 'react';
import { fileCardKey, type ChatGeneratedFile, type ChatGeneratedMedia } from '../model/chatTypes';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import { ChatGeneratedImageCard } from './ChatGeneratedImageCard';
import { ChatDocumentPreview, type ChatDocumentSource } from './ChatDocumentPreview';
import { ChatBrowserPage, type BrowserPageHandle } from './ChatBrowserPage';
import { emptyBrowserTabs, reduceBrowserTabs } from '../browser/chatBrowserTabs';
import { setChatBrowserBookmark, useChatBrowserBookmarks, type BrowserBookmark } from '../storage/chatBrowserBookmarks';

export type WorkspaceTab = 'workspace' | 'html' | 'media' | 'browser' | 'code' | 'document';
export type WorkbenchBrowserHandle = BrowserPageHandle & { openUrl: (url: string) => void };
export type WorkspaceCode = { path: string; content: string; truncated: boolean };
export type BrowserBookmarks = {
  items: BrowserBookmark[];
  add: (url: string, name?: string) => boolean;
  remove: (url: string) => void;
};
export type BrowserOpenRequest = { url?: string };
export type WorkspaceRenderer = (onOpenUrl: (url: string) => void, onOpenCode: (code: WorkspaceCode) => void, bookmarks: BrowserBookmarks) => ReactNode;
export type WorkbenchDocumentTab = { id: string; source: ChatDocumentSource };

export function ChatWorkbenchPreview({ ref, mode, onModeChange, onClose, onMinimize, onExpand, expanded, workspace, html, documents, media = [], files = [], onAddToCanvas, onEdit, onPreviewMedia, browserRequest, browserObscured }: {
  ref?: Ref<WorkbenchBrowserHandle>;
  mode: WorkspaceTab;
  onModeChange: (mode: WorkspaceTab) => void;
  onClose: () => void;
  onMinimize?: () => void;
  onExpand: () => void;
  expanded?: boolean;
  html?: ReactNode;
  documents?: {
    conversationId: string;
    tabs: WorkbenchDocumentTab[];
    activeId?: string;
    onOpen: (source: ChatDocumentSource) => void;
    onSelect: (id: string) => void;
    onClose: (id: string) => void;
  };
  workspace: WorkspaceRenderer;
  media?: ChatGeneratedMedia[];
  files?: ChatGeneratedFile[];
  onAddToCanvas?: (media: ChatGeneratedMedia) => void;
  onEdit?: (media: ChatGeneratedMedia) => void;
  onPreviewMedia?: (media: ChatGeneratedMedia) => void;
  browserRequest?: BrowserOpenRequest;
  browserObscured?: boolean;
}) {
  const [{ tabs, active: activeBrowser }, dispatch] = useReducer(reduceBrowserTabs, emptyBrowserTabs);
  const activePage = useRef<BrowserPageHandle>(null);
  const [code, setCode] = useState<WorkspaceCode>();
  const handledRequest = useRef<BrowserOpenRequest | undefined>(undefined);
  const previewRef = useRef<HTMLElement>(null);
  const bookmarks = useChatBrowserBookmarks();
  const [bookmarkError, setBookmarkError] = useState('');
  const saveBookmark = (url: string, saved: boolean) => {
    try {
      setChatBrowserBookmark(url, saved);
      setBookmarkError('');
    } catch {
      setBookmarkError('常用网页保存失败。');
    }
  };
  const addBookmark = (url: string, name?: string) => {
    setBookmarkError('');
    try { return setChatBrowserBookmark(url, true, name); }
    catch { return false; } // Keep the form (and its unsaved values) open for retry.
  };
  const openUrl = useCallback((url: string) => {
    dispatch({ type: 'open', id: crypto.randomUUID(), url });
    onModeChange('browser');
  }, [onModeChange]);
  useImperativeHandle(ref, () => ({
    openUrl,
    getVisibleUrl: () => mode === 'browser' && !browserObscured ? activePage.current?.getVisibleUrl() : undefined,
    readVisibleStructure: async url => mode === 'browser' && !browserObscured ? activePage.current?.readVisibleStructure(url) : undefined,
  }), [openUrl, mode, browserObscured]);
  useLayoutEffect(() => {
    if (!browserRequest || handledRequest.current === browserRequest) return;
    handledRequest.current = browserRequest;
    if (browserRequest.url) {
      openUrl(browserRequest.url);
      previewRef.current?.focus({ preventScroll: true });
    } else {
      onModeChange('workspace');
      requestAnimationFrame(() => previewRef.current?.querySelector<HTMLInputElement>('.chat-workspace-home__search input')?.focus({ preventScroll: true }));
    }
  }, [browserRequest, onModeChange, openUrl]);
  const updateUrl = useCallback((id: string, url: string) => dispatch({ type: 'navigate', id, url }), []);
  const closeTab = (id: string) => {
    dispatch({ type: 'close', id });
    if (tabs.length === 1 && mode === 'browser') onModeChange('workspace');
  };
  const expandLabel = browserRequest ? (expanded ? '还原浏览器浮窗' : '放大浏览器浮窗') : '切换预览宽度';
  const activeDocument = mode === 'document' && documents?.tabs.find(tab => tab.id === documents.activeId);
  return <aside ref={previewRef} className="chat-workbench-preview" tabIndex={browserRequest ? -1 : undefined}
    aria-label={browserRequest ? '浏览器浮窗' : '工作区面板'} onKeyDown={event => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    onClose();
  }}>
    <header className="chat-workbench-preview__tabs" data-browser-titlebar={browserRequest ? true : undefined} role="group" aria-label="工作区标签">
      <div className="chat-workbench-preview__tab-list">
        <button type="button" className="chat-workbench-preview__tab" aria-pressed={mode === 'workspace'} onClick={() => onModeChange('workspace')}><Plus size={14} /><span>新标签页</span></button>
        {tabs.map(tab => <div key={tab.id} className="chat-workbench-preview__browser-tab" data-active={mode === 'browser' && tab.id === activeBrowser}>
          <button type="button" className="chat-workbench-preview__tab" title={tab.url} aria-pressed={mode === 'browser' && tab.id === activeBrowser} onClick={() => { dispatch({ type: 'select', id: tab.id }); onModeChange('browser'); }}><Globe2 size={13} /><span>{new URL(tab.url).hostname}</span></button>
          <button type="button" className="chat-workbench-preview__tab-close" onClick={() => closeTab(tab.id)} aria-label="关闭网页标签"><X size={12} /></button>
        </div>)}
        {!browserRequest && <>
          <button type="button" className="chat-workbench-preview__tab" aria-pressed={mode === 'html'} onClick={() => onModeChange('html')}><Globe2 size={13} /><span>原型</span></button>
          {code && <button type="button" className="chat-workbench-preview__tab" aria-pressed={mode === 'code'} onClick={() => onModeChange('code')} title={code.path}><Braces size={13} /><span>{code.path.split(/[\\/]/).pop()}</span></button>}
          <button type="button" className="chat-workbench-preview__tab" aria-pressed={mode === 'media'} onClick={() => onModeChange('media')}><FileImage size={13} /><span>成果</span></button>
          {documents?.tabs.map(tab => (
            <div key={tab.id} className="chat-workbench-preview__browser-tab" data-active={activeDocument === tab}>
              <button type="button" className="chat-workbench-preview__tab" title={tab.source.name} aria-pressed={activeDocument === tab}
                onClick={() => documents.onSelect(tab.id)}><FileText size={13} /><span>{tab.source.name}</span></button>
              <button type="button" className="chat-workbench-preview__tab-close" aria-label={`关闭文档标签：${tab.source.name}`}
                onClick={() => documents.onClose(tab.id)}><X size={12} /></button>
            </div>
          ))}
        </>}
      </div>
      {onMinimize && <button type="button" onClick={onMinimize} aria-label="最小化浏览器" title="最小化浏览器"><Minus size={15} /></button>}
      <button type="button" onClick={onExpand} aria-label={expandLabel} title={expandLabel}>{expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
      <button type="button" className="chat-workbench-preview__close" onClick={onClose} aria-label={browserRequest ? '关闭浏览器浮窗' : '关闭工作区面板'}
        title={browserRequest ? '关闭浏览器浮窗' : '关闭工作区面板'}>{browserRequest ? <X size={15} /> : <PanelRightClose size={15} />}</button>
    </header>
    <div className="chat-workbench-preview__content">
      {bookmarkError && <p className="chat-browser-error" role="status">{bookmarkError}</p>}
      <div className="chat-workbench-preview__workspace" hidden={mode !== 'workspace'}>{workspace(openUrl, value => { setCode(value); onModeChange('code'); }, {
        items: bookmarks, add: addBookmark, remove: url => saveBookmark(url, false),
      })}</div>
      {tabs.map(tab => {
        const bookmarked = bookmarks.some(item => item.url === tab.url);
        return <ChatBrowserPage key={tab.id} ref={tab.id === activeBrowser ? activePage : undefined} id={tab.id}
          url={tab.url} active={mode === 'browser' && tab.id === activeBrowser} obscured={browserObscured} onUrl={updateUrl}
          bookmarked={bookmarked} onToggleBookmark={() => saveBookmark(tab.url, !bookmarked)} />;
      })}
      {mode === 'html' && html}
      {!browserRequest && documents && activeDocument && <ChatDocumentPreview
        key={activeDocument.id} docked conversationId={documents.conversationId}
        source={activeDocument.source} onClose={() => documents.onClose(activeDocument.id)} />}
      {mode === 'code' && code && <section className="chat-workbench-source"><header>{code.path}{code.truncated && ' · 预览已截断'}</header><pre><code>{code.content}</code></pre></section>}
      {mode === 'media' && <div className="chat-workbench-preview__media">
        {!media.length && !files.length && <p>当前会话还没有图片或文件。</p>}
        {media.map(item => <ChatGeneratedImageCard key={item.id} media={item} onAddToCanvas={onAddToCanvas} onEdit={onEdit} onPreview={onPreviewMedia} />)}
        {files.map(item => <ChatGeneratedFileCard key={fileCardKey(item)} file={item} onPreviewDocument={documents?.onOpen}
          conversationId={documents?.conversationId} onPreviewMedia={onPreviewMedia} />)}
      </div>}
    </div>
  </aside>;
}
