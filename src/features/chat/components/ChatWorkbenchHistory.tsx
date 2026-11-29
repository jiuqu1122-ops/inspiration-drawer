import { invoke } from '@tauri-apps/api/core';
import {
  Archive, ArrowDown, ArrowDownUp, ArrowUp, ChevronDown, ChevronRight, Copy, Download,
  Ellipsis, Eye, EyeOff, Folder, FolderOpen, List, PanelLeft, Pin, PinOff, Plus,
  SlidersHorizontal, SquarePen, Trash2, Undo2, X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { useWorkbenchSearchDisclosure, WorkbenchSearchField, WorkbenchSearchToggle } from '../../drawer/components/WorkbenchSearchField';
import { ChatActivityRing } from './ChatActivityRing';
import type { ChatActivityMap } from '../model/chatActivity';
import { conversationDisplayTitle } from '../model/chatConversationTitle';
import type { ChatConversation } from '../model/chatTypes';
import { chatConversationInScope, listArchivedChatConversations } from '../storage/chatStorage';
import { assignChatProject, changeChatProjectSection, editChatProject, removeChatProject, updateChatHistoryPreferences, useChatHistoryPreferences, type HistorySection } from '../storage/chatWorkbenchHistoryPreferences';
import { copyChatSessionText, exportChatSessionText } from '../storage/chatSessionHistory';
import { ChatProjectDialog } from './ChatProjectDialog';
import { ChatSessionSearchResults } from './ChatSessionSearchResults';
import { ChatHistoryDialog, ChatHistoryPopover, type HistoryMenuItem } from './ChatHistoryOverlays';

const PROJECT_PREVIEW_LIMIT = 5;
const ARCHIVE_PAGE_SIZE = 50;

type MenuTarget = { kind: 'recent' | 'projects' } | { kind: 'row'; item: ChatConversation } | { kind: 'project'; name: string };
type Submenu = 'organize' | 'sort' | 'show' | 'project' | 'section' | 'projectSection' | 'copy';
type DialogTarget = { kind: 'section'; project?: string } | { kind: 'archive' }
  | { kind: 'editProject' | 'archiveProject'; project: string } | { kind: 'rename'; item: ChatConversation };

export function ChatWorkbenchHistory({
  conversations, activeId, activityById, emptyActive, onNew, onNewProject, onMoveProject, onSelect, onRename, onArchive, onRestore, onExport, onCopy, onDelete, onError,
}: {
  conversations: ChatConversation[];
  activeId?: string;
  activityById?: ChatActivityMap;
  emptyActive: boolean;
  onNew: (folder?: string, onCreated?: (id: string) => void) => Promise<void>;
  onNewProject: (anchor: HTMLElement) => void;
  onMoveProject: (id: string, project: string) => Promise<void>;
  onSelect: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onArchive: (id: string) => Promise<void>;
  onRestore: (item: ChatConversation) => Promise<void>;
  onExport: (item: ChatConversation) => Promise<void>;
  onCopy: (item: ChatConversation, text: boolean) => Promise<void>;
  onDelete: (id: string) => Promise<boolean>;
  onError: (error: string) => void;
}) {
  const historySearch = useWorkbenchSearchDisclosure();
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [fullProjects, setFullProjects] = useState<string[]>([]);
  const preferences = useChatHistoryPreferences();
  const [menu, setMenu] = useState<{ anchor: HTMLElement; target: MenuTarget; sub?: Submenu }>();
  const menuAnchor = useRef<HTMLElement>(null);
  const dialogAnchor = useRef<HTMLElement>(null);
  const [dialog, setDialog] = useState<DialogTarget>();
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const recentId = useId();
  const nameId = useId();

  const setPreferences = updateChatHistoryPreferences;

  const closeMenu = useCallback((restoreFocus = true) => {
    if (restoreFocus) menuAnchor.current?.focus({ preventScroll: true });
    setMenu(undefined);
  }, []);
  const toggleMenu = (event: MouseEvent<HTMLElement>, target: MenuTarget) => {
    const anchor = event.currentTarget;
    if (menu?.anchor === anchor) {
      closeMenu();
      return;
    }
    menuAnchor.current = anchor;
    setMenu({ anchor, target });
  };
  const openDialog = (target: DialogTarget, anchor = menu?.anchor ?? document.activeElement as HTMLElement | null) => {
    dialogAnchor.current = anchor;
    closeMenu(false);
    setName(target.kind === 'rename' ? conversationDisplayTitle(target.item) : '');
    setDialogError('');
    setDialog(target);
  };
  const closeDialog = () => {
    setDialog(undefined);
    requestAnimationFrame(() => dialogAnchor.current?.focus({ preventScroll: true }));
  };
  const toggleCollapsed = (key: string) => setCollapsed(current =>
    current.includes(key) ? current.filter(value => value !== key) : [...current, key]);
  const reveal = (key: string) => setCollapsed(current => current.filter(value => value !== key));
  const flipUnread = (id: string) => setPreferences(current => ({
    ...current, unread: current.unread.includes(id) ? current.unread.filter(value => value !== id) : [...current.unread, id],
  }));
  const flipPin = (id: string) => {
    setPreferences(current => {
      const pinned = current.pinned.includes(id);
      return { ...current, pinned: pinned ? current.pinned.filter(value => value !== id) : [...current.pinned, id],
        hidden: pinned ? current.hidden : current.hidden.filter(section => section !== 'pinned') };
    });
  };
  const assign = (id: string, key: 'assignment' | 'sectionAssignment', value: string) => {
    setPreferences(current => {
      if (key === 'assignment') return assignChatProject(current, id, value);
      const assignment = { ...current.assignment };
      const sectionAssignment = { ...current.sectionAssignment };
      if (value) { sectionAssignment[id] = value; delete assignment[id]; }
      else delete sectionAssignment[id];
      return { ...current, assignment, sectionAssignment };
    });
    if (value) reveal((key === 'assignment' ? 'project:' : 'section:') + value);
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = name.trim();
    if (!dialog || pending) return;
    if (dialog.kind === 'archiveProject') {
      setPending(true);
      const items = projectConversations(dialog.project).sort((a, b) => Number(a.id === activeId) - Number(b.id === activeId));
      let failed = 0;
      for (const item of items) {
        try { await onArchive(item.id); } catch { failed += 1; }
      }
      setPending(false);
      if (failed) setDialogError(`已归档 ${items.length - failed} 个会话，${failed} 个未归档。可稍后重试。`);
      else closeDialog();
      return;
    }
    if (!value) return;
    if (dialog.kind === 'section') {
      if (preferences.sections.some(existing => existing.toLocaleLowerCase() === value.toLocaleLowerCase())) {
        setDialogError('这个名称已存在。');
        return;
      }
      setPreferences(current => {
        const next = { ...current, sections: [...current.sections, value] };
        return dialog.project ? changeChatProjectSection(next, dialog.project, value) : next;
      });
      reveal('section:' + value);
      closeDialog();
      return;
    }
    if (dialog.kind !== 'rename') return;
    setPending(true);
    try {
      await onRename(dialog.item.id, value);
      closeDialog();
    } catch (error) {
      setDialogError(String(error));
    } finally {
      setPending(false);
    }
  };
  const search = historySearch.query.trim();
  const matching = useMemo(() => conversations
    .filter(item => item.title !== '新对话' || item.firstUserMessage != null)
    .sort((a, b) => b.updatedAt - a.updatedAt), [conversations]);
  const visibleGroups = (section: HistorySection) => !preferences.hidden.includes(section);
  const inProject = (id: string) => preferences.projects.includes(preferences.assignment[id]);
  const inSection = (id: string) => preferences.sections.includes(preferences.sectionAssignment[id]);
  const isPinned = (id: string) => preferences.pinned.includes(id);
  const inPinnedGroup = (id: string) => visibleGroups('pinned') && isPinned(id);
  const projectFolder = (project: string) => Object.prototype.hasOwnProperty.call(preferences.projectFolders, project)
    ? preferences.projectFolders[project] : undefined;
  const projectConversations = (project: string) => conversations.filter(item => preferences.assignment[item.id] === project);
  const orderedProjects = [...preferences.projects].sort((a, b) =>
    Number(preferences.pinnedProjects.includes(b)) - Number(preferences.pinnedProjects.includes(a)));
  const draftAtTop = emptyActive && !activityById?.has(activeId || '') && !search && conversations.some(item => item.id === activeId && item.title === '新对话'
    && item.firstUserMessage == null && !isPinned(item.id) && !inProject(item.id) && !inSection(item.id));
  const recent = matching.filter(item => !inPinnedGroup(item.id)
    && (!inProject(item.id) || !visibleGroups('projects')) && !inSection(item.id));
  if (preferences.recentOrder === 'created') recent.sort((a, b) => b.createdAt - a.createdAt);
  const manualRows = (project: string) => {
    const rows = matching.filter(item => preferences.assignment[item.id] === project && !inPinnedGroup(item.id));
    if (preferences.projectOrder === 'manual' && Array.isArray(preferences.manualOrder[project])) {
      const order = new Map(preferences.manualOrder[project].map((id, index) => [id, index]));
      rows.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || b.updatedAt - a.updatedAt);
    }
    return rows;
  };
  const runAction = (action: () => void | Promise<void>): HistoryMenuItem['action'] => () => {
    closeMenu();
    void Promise.resolve().then(action).catch(error => onError(String(error)));
  };
  const setSub = (sub: Submenu) => setMenu(current => current ? { ...current, sub } : current);
  const clearRow = (id: string) => setPreferences(current => {
    const assignment = { ...current.assignment };
    const sectionAssignment = { ...current.sectionAssignment };
    delete assignment[id];
    delete sectionAssignment[id];
    return { ...current, assignment, sectionAssignment,
      pinned: current.pinned.filter(value => value !== id),
      unread: current.unread.filter(value => value !== id),
      manualOrder: Object.fromEntries(Object.entries(current.manualOrder).map(([key, rows]) => [key, rows.filter(value => value !== id)])) };
  });
  const moveInProject = (project: string, id: string, direction: number) => {
    const order = manualRows(project).map(item => item.id);
    const index = order.indexOf(id);
    const other = index + direction;
    if (index < 0 || other < 0 || other >= order.length) return;
    [order[index], order[other]] = [order[other], order[index]];
    setPreferences(current => ({ ...current, manualOrder: { ...current.manualOrder, [project]: order } }));
  };
  const newConversation = (project?: string) => {
    void onNew(project ? projectFolder(project) : undefined,
      project ? id => assign(id, 'assignment', project) : undefined).catch(error => onError(String(error)));
  };

  const menuItems = (sub?: Submenu): HistoryMenuItem[] => {
    if (!menu) return [];
    const { target } = menu;
    if (sub === 'organize') {
      const keys = ['recent', ...preferences.projects.map(project => 'project:' + project),
        ...preferences.sections.map(section => 'section:' + section)];
      return [
        { label: '展开全部分组', icon: <ChevronDown />, action: runAction(() => setCollapsed([])) },
        { label: '折叠全部分组', icon: <ChevronRight />, action: runAction(() => setCollapsed(keys)) },
        { label: '已归档会话', icon: <Archive />, divider: true, action: () => openDialog({ kind: 'archive' }) },
      ];
    }
    if (sub === 'show') return ([
      ['pinned', '置顶'], ['projects', '项目'], ['recent', '最近'],
    ] as const).map(([section, label]) => ({
      label, checked: !preferences.hidden.includes(section),
      action: runAction(() => setPreferences(current => ({ ...current, hidden: current.hidden.includes(section)
        ? current.hidden.filter(value => value !== section) : [...current.hidden, section] }))),
    }));
    if (sub === 'sort') return target.kind === 'projects'
      ? (['updated', 'manual'] as const).map(order => ({
        label: order === 'updated' ? '最近更新' : '手动排序', checked: preferences.projectOrder === order,
        action: runAction(() => setPreferences(current => ({ ...current, projectOrder: order }))),
      }))
      : (['updated', 'created'] as const).map(order => ({
        label: order === 'updated' ? '最近更新' : '创建时间', checked: preferences.recentOrder === order,
        action: runAction(() => setPreferences(current => ({ ...current, recentOrder: order }))),
      }));

    const organize = { label: '整理侧边栏', icon: <PanelLeft />, submenu: true, action: () => setSub('organize') };
    const show = { label: '显示', icon: <Eye />, submenu: true, action: () => setSub('show') };
    if (target.kind === 'projects') return [
      organize,
      { label: '项目内会话排序', icon: <ArrowDownUp />, submenu: true, action: () => setSub('sort') },
      show,
    ];
    if (target.kind === 'recent') return [
      organize, { label: '排序方式', icon: <ArrowDownUp />, submenu: true, action: () => setSub('sort') }, show,
      { label: '新建分区', icon: <Plus />, divider: true, action: () => openDialog({ kind: 'section' }) },
    ];
    if (target.kind === 'project') {
      const project = target.name;
      const pinned = preferences.pinnedProjects.includes(project);
      const folder = projectFolder(project);
      const currentSection = preferences.projectSections[project];
      if (sub === 'projectSection') {
        const move = (section: string) => runAction(() => {
          setPreferences(current => changeChatProjectSection(current, project, section));
          if (section) reveal('section:' + section);
        });
        return [
          { label: '项目列表', checked: !currentSection, action: move('') },
          ...preferences.sections.map(section => ({ label: section, icon: <List />, checked: section === currentSection, action: move(section) })),
          { label: '新建分区…', icon: <Plus />, divider: true, action: () => openDialog({ kind: 'section', project }) },
        ];
      }
      return [
        { label: '在项目内新建对话', icon: <SquarePen />, action: runAction(() => newConversation(project)) },
        { label: pinned ? '取消置顶' : '置顶项目', icon: pinned ? <PinOff /> : <Pin />, action: runAction(() => setPreferences(current => ({
          ...current, pinnedProjects: pinned ? current.pinnedProjects.filter(name => name !== project) : [...current.pinnedProjects, project],
        }))) },
        { label: '编辑项目', icon: <Folder />, action: () => openDialog({ kind: 'editProject', project }) },
        { label: '移动项目到分区', icon: <List />, submenu: true, action: () => setSub('projectSection') },
        { label: '在资源管理器中打开', icon: <FolderOpen />, disabled: !folder, action: runAction(async () => {
          if (folder) await invoke('show_in_folder', { path: folder });
        }) },
        { label: '归档项目内会话', icon: <Archive />, divider: true, disabled: !projectConversations(project).length,
          action: () => openDialog({ kind: 'archiveProject', project }) },
        { label: '移除项目', icon: <X />, danger: true, action: () => {
          closeMenu(false);
          setPreferences(current => removeChatProject(current, project));
          reveal('recent');
        } },
      ];
    }
    if (target.kind !== 'row') return [];
    const { item } = target;
    const project = preferences.assignment[item.id];
    const section = preferences.sectionAssignment[item.id];
    if (sub === 'project' || sub === 'section') {
      const isProject = sub === 'project';
      const current = isProject ? project : section;
      const move = async (value: string) => {
        if (isProject) {
          await onMoveProject(item.id, value);
          if (value) reveal('project:' + value);
        } else {
          if (value && project) await onMoveProject(item.id, '');
          assign(item.id, 'sectionAssignment', value);
        }
      };
      return [
        { label: '移回最近', action: runAction(() => move('')), disabled: !current },
        ...(isProject ? preferences.projects : preferences.sections).map(value => ({
          label: value, icon: isProject ? <Folder /> : <List />, checked: value === current,
          action: runAction(() => move(value)),
        })),
      ];
    }
    if (sub === 'copy') return [
      { label: '复制标题', icon: <Copy />, action: runAction(() => onCopy(item, false)) },
      { label: '复制对话文本', icon: <Copy />, action: runAction(() => copyChatSessionText(item.id)) },
    ];
    const pinned = isPinned(item.id);
    const unread = preferences.unread.includes(item.id);
    const rows = project && !inPinnedGroup(item.id) && preferences.projectOrder === 'manual' ? manualRows(project) : [];
    const index = rows.findIndex(row => row.id === item.id);
    return [
      { label: '重命名', icon: <SquarePen />, action: () => openDialog({ kind: 'rename', item }) },
      { label: pinned ? '取消置顶' : '置顶', icon: pinned ? <PinOff /> : <Pin />, action: runAction(() => flipPin(item.id)) },
      { label: unread ? '标记为已读' : '标记为未读', icon: unread ? <Eye /> : <EyeOff />, action: runAction(() => flipUnread(item.id)) },
      { label: '移动到项目', icon: <Folder />, submenu: true, disabled: !preferences.projects.length, action: () => setSub('project') },
      { label: '移动到分区', icon: <List />, submenu: true, disabled: !preferences.sections.length, action: () => setSub('section') },
      ...(rows.length > 1 && index >= 0 ? [
        { label: '在项目内上移', icon: <ArrowUp />, disabled: index <= 0, action: runAction(() => moveInProject(project, item.id, -1)) },
        { label: '在项目内下移', icon: <ArrowDown />, disabled: index >= rows.length - 1, action: runAction(() => moveInProject(project, item.id, 1)) },
      ] : []),
      { label: '导出对话正文（.txt）', icon: <Download />, divider: true, action: runAction(() => exportChatSessionText(item)) },
      { label: '导出完整会话日志', icon: <Archive />, action: runAction(() => onExport(item)) },
      { label: '复制', icon: <Copy />, submenu: true, action: () => setSub('copy') },
      { label: '归档', icon: <Archive />, divider: true, action: runAction(() => onArchive(item.id)) },
      { label: '删除', icon: <Trash2 />, danger: true, action: runAction(async () => { if (await onDelete(item.id)) clearRow(item.id); }) },
    ];
  };

  const renderRows = (rows: ChatConversation[]) => rows.map(item => {
    const title = conversationDisplayTitle(item);
    const active = item.id === activeId;
    const pinned = isPinned(item.id);
    const unread = preferences.unread.includes(item.id);
    const menuOpen = menu?.target.kind === 'row' && menu.target.item.id === item.id;
    return <div className="workbench-history__line" data-active={active} data-menu-open={menuOpen} key={item.id}
      onContextMenu={event => { event.preventDefault(); toggleMenu(event, { kind: 'row', item }); }}>
      <button type="button" className="workbench-panel__item" aria-current={active ? 'true' : undefined}
        aria-label={unread ? title + '，未读' : undefined}
        onClick={() => { closeMenu(false); if (unread) flipUnread(item.id); onSelect(item.id); }} title={title}>
        {unread && <span className="workbench-history__unread" aria-hidden="true" />}
        <span>{title}</span><ChatActivityRing phase={activityById?.get(item.id)} />
      </button>
      <div className="workbench-history__row-actions">
        <button type="button" className="workbench-history__icon" data-pin={pinned || undefined}
          aria-label={pinned ? '取消置顶 ' + title : '置顶 ' + title}
          title={pinned ? '取消置顶' : '置顶'} onClick={() => flipPin(item.id)}><Pin /></button>
        <button type="button" data-history-more className="workbench-history__icon" aria-label={title + '的会话操作'}
          aria-haspopup="menu" aria-expanded={menuOpen && menu?.anchor.tagName === 'BUTTON'} title="会话操作"
          onClick={event => toggleMenu(event, { kind: 'row', item })}><Ellipsis /></button>
      </div>
    </div>;
  });

  const renderProject = (project: string) => {
    const expanded = !collapsed.includes('project:' + project);
    const showAll = fullProjects.includes(project);
    const rows = manualRows(project);
    const visibleRows = showAll ? rows : rows.slice(0, PROJECT_PREVIEW_LIMIT);
    const active = rows.find(item => item.id === activeId);
    if (!showAll && rows.length > PROJECT_PREVIEW_LIMIT && active && !visibleRows.includes(active)) visibleRows[PROJECT_PREVIEW_LIMIT - 1] = active;
    const Icon = expanded ? FolderOpen : Folder;
    const projectMenu = menu?.target.kind === 'project' && menu.target.name === project;
    return <div key={project} className="workbench-history__project">
      <div className="workbench-history__line" data-menu-open={projectMenu}>
        <button type="button" className="workbench-panel__item workbench-history__folder" aria-expanded={expanded}
          title={projectFolder(project) || project} onClick={() => toggleCollapsed('project:' + project)}>
          <Icon /><span>{project}</span>{preferences.pinnedProjects.includes(project) && <Pin aria-label="已置顶" />}
        </button>
        <div className="workbench-history__row-actions">
          <button type="button" className="workbench-history__icon" aria-haspopup="menu" aria-expanded={projectMenu}
            aria-label={project + '的项目操作'} title="项目操作" onClick={event => toggleMenu(event, { kind: 'project', name: project })}>
            <Ellipsis />
          </button>
          <button type="button" className="workbench-history__icon" aria-label={`在 ${project} 新建对话`} title="在项目内新建对话"
            onClick={() => newConversation(project)}><SquarePen /></button>
        </div>
      </div>
      {expanded && <div className="workbench-history__project-rows">
        {renderRows(visibleRows)}
        {!visibleRows.length && <button type="button" className="workbench-panel__item workbench-history__more"
          onClick={() => newConversation(project)}><Plus />新建对话</button>}
        {rows.length > PROJECT_PREVIEW_LIMIT && <button type="button" className="workbench-panel__item workbench-history__more" aria-expanded={showAll}
          onClick={() => setFullProjects(current => showAll ? current.filter(value => value !== project) : [...current, project])}>
          {showAll ? '收起' : '显示全部'}
        </button>}
      </div>}
    </div>;
  };

  const iconButton = (label: string, icon: React.ReactNode, action: (event: MouseEvent<HTMLButtonElement>) => void, expanded?: boolean) =>
    <button type="button" className="workbench-history__icon" aria-label={label} title={label} onClick={action}
      aria-haspopup={expanded === undefined ? undefined : 'menu'} aria-expanded={expanded}>{icon}</button>;
  const recentExpanded = !collapsed.includes('recent');
  const pinnedRows = matching.filter(item => isPinned(item.id));
  const subheading = menu?.sub ? {
    organize: '整理侧边栏', sort: menu.target.kind === 'projects' ? '项目内会话排序' : '排序方式', show: '显示',
    project: '移动到项目', section: '移动到分区', projectSection: '移动项目到分区', copy: '复制',
  }[menu.sub] : undefined;
  const dialogTitle = dialog ? { section: '新建分区', rename: '重命名会话', archive: '已归档会话',
    editProject: '编辑项目', archiveProject: '归档项目内会话' }[dialog.kind] : '';
  const menuProject = menu?.target.kind === 'project' ? menu.target.name : undefined;
  const renderProjects = (section?: string) => orderedProjects
    .filter(project => preferences.projectSections[project] === section).map(renderProject);

  return <>
    <div className="workbench-history__top">
      <div className="workbench-panel__header">
        <h2>会话</h2>
        <div className="workbench-heading-actions">
          {!visibleGroups('recent') && iconButton('会话侧边栏选项', <SlidersHorizontal />,
            event => toggleMenu(event, { kind: 'recent' }), menu?.target.kind === 'recent')}
          <WorkbenchSearchToggle label="搜索会话" expanded={historySearch.expanded} onToggle={historySearch.toggle} buttonRef={historySearch.toggleRef} />
        </div>
      </div>
      <button type="button" className="workbench-panel__item workbench-history__new" aria-current={draftAtTop ? 'true' : undefined}
        onClick={() => { if (draftAtTop && activeId) onSelect(activeId); else newConversation(); }}>
        <SquarePen />新对话
      </button>
      {historySearch.expanded && <WorkbenchSearchField label="搜索会话" placeholder="搜索此列表的标题和对话正文" value={historySearch.query}
        onChange={historySearch.setQuery} onDismiss={historySearch.dismiss} autoFocus />}
    </div>
    <div className="workbench-panel__list workbench-history__list">
      {search ? <ChatSessionSearchResults query={search} conversations={matching} renderRows={renderRows} /> : <>
        {visibleGroups('pinned') && pinnedRows.length > 0 && <section className="workbench-history__section" aria-label="置顶">
          <div className="workbench-history__heading"><h3>置顶</h3></div>
          {renderRows(pinnedRows)}
        </section>}
        {visibleGroups('projects') && <section className="workbench-history__section" aria-label="项目">
          <div className="workbench-history__heading">
            <h3>项目</h3>
            <div className="workbench-history__heading-actions">
              {iconButton('项目选项', <SlidersHorizontal />, event => toggleMenu(event, { kind: 'projects' }), menu?.target.kind === 'projects')}
              {iconButton('新建项目', <Plus />, event => onNewProject(event.currentTarget))}
            </div>
          </div>
          {renderProjects()}
        </section>}
        {preferences.sections.map(section => {
          const key = 'section:' + section;
          const expanded = !collapsed.includes(key);
          return <section className="workbench-history__section" aria-label={section} key={key}>
            <div className="workbench-history__heading">
              <h3><button type="button" className="workbench-history__recent-toggle" aria-expanded={expanded}
                onClick={() => toggleCollapsed(key)}>{section}<ChevronDown /></button></h3>
            </div>
            {expanded && visibleGroups('projects') && renderProjects(section)}
            {expanded && renderRows(matching.filter(item => preferences.sectionAssignment[item.id] === section && !inPinnedGroup(item.id)))}
          </section>;
        })}
        {visibleGroups('recent') && <section className="workbench-history__section workbench-history__recent" aria-label="最近">
          <div className="workbench-history__heading">
            <h3><button type="button" className="workbench-history__recent-toggle" aria-expanded={recentExpanded}
              aria-controls={recentId} onClick={() => toggleCollapsed('recent')}>最近<ChevronDown /></button></h3>
            <div className="workbench-history__heading-actions">
              {iconButton('最近会话选项', <SlidersHorizontal />, event => toggleMenu(event, { kind: 'recent' }), menu?.target.kind === 'recent')}
            </div>
          </div>
          <div id={recentId} hidden={!recentExpanded}>{recentExpanded && renderRows(recent)}</div>
        </section>}
      </>}
    </div>
    {menu && <ChatHistoryPopover anchor={menu.anchor} items={menuItems()}
      heading={menuProject && <div className="workbench-history-menu__project-summary" role="presentation">
        <strong>{menuProject}</strong>
        <span>{projectConversations(menuProject).length} 个会话</span>
        {projectFolder(menuProject) && <span>{projectFolder(menuProject)}</span>}
      </div>}
      submenu={subheading ? { label: subheading, items: menuItems(menu.sub) } : undefined} onClose={closeMenu}
      onBack={() => setMenu(current => current ? { ...current, sub: undefined } : current)} />}
    {dialog?.kind === 'editProject' && <ChatProjectDialog project={{ name: dialog.project, folder: projectFolder(dialog.project) }}
      onDismiss={closeDialog} onCreate={(name, folder) => {
        setPreferences(current => editChatProject(current, dialog.project, name, folder));
        setCollapsed(current => current.map(key => key === 'project:' + dialog.project ? 'project:' + name : key));
        setFullProjects(current => current.map(project => project === dialog.project ? name : project));
      }} />}
    {dialog && dialog.kind !== 'editProject' && <ChatHistoryDialog title={dialogTitle} onDismiss={closeDialog} dismissDisabled={pending}>
      <header className="workbench-history-dialog__header">
        <h2>{dialogTitle}</h2>
        <button type="button" className="workbench-history__icon" aria-label="关闭" disabled={pending} onClick={closeDialog}><X /></button>
      </header>
      {dialog.kind === 'archive' ? <ArchivedConversations onRestore={onRestore} /> : <form onSubmit={submit}>
        {dialog.kind === 'archiveProject' ? <p>将「{dialog.project}」内的 {projectConversations(dialog.project).length} 个会话移入归档，可从「已归档会话」恢复。</p> : <>
        <label htmlFor={nameId}>{dialog.kind === 'section' ? '分区名称' : '会话名称'}</label>
        <div className="workbench-field workbench-history-dialog__input">
          <input id={nameId} value={name}
            maxLength={dialog.kind === 'rename' ? 80 : 40} autoFocus onChange={event => { setName(event.currentTarget.value); setDialogError(''); }} />
        </div>
        </>}
        {dialogError && <p className="workbench-history-dialog__error" role="alert">{dialogError}</p>}
        <footer>
          <button type="button" className="workbench-control" disabled={pending} onClick={closeDialog}>取消</button>
          <button type="submit" className="workbench-control workbench-control--primary" disabled={pending || (dialog.kind === 'archiveProject' ? !projectConversations(dialog.project).length : !name.trim())}>
            {dialog.kind === 'rename' ? '保存' : dialogTitle}
          </button>
        </footer>
      </form>}
    </ChatHistoryDialog>}
  </>;
}

function ArchivedConversations({ onRestore }: { onRestore: (item: ChatConversation) => Promise<void> }) {
  const [items, setItems] = useState<ChatConversation[]>([]);
  const [pageStart, setPageStart] = useState(0);
  const nextOffset = useRef(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pendingId, setPendingId] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const records = await listArchivedChatConversations(ARCHIVE_PAGE_SIZE, pageStart);
        if (!cancelled) {
          setItems(current => [...current, ...records.filter(item => chatConversationInScope(item, 'desktop'))]);
          nextOffset.current = pageStart + records.length;
          setHasMore(records.length === ARCHIVE_PAGE_SIZE);
        }
      } catch (error) {
        if (!cancelled) setError(String(error));
      } finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [pageStart]);
  const restore = async (item: ChatConversation) => {
    setPendingId(item.id);
    setError('');
    try {
      await onRestore(item);
      setItems(current => current.filter(currentItem => currentItem.id !== item.id));
      nextOffset.current -= 1;
    } catch (error) {
      setError(String(error));
    } finally { setPendingId(''); }
  };
  return <div className="workbench-history-dialog__archive">
    {items.map(item => <div key={item.id}>
      <span title={conversationDisplayTitle(item)}>{conversationDisplayTitle(item)}</span>
      <button type="button" className="workbench-control" disabled={!!pendingId || loading} onClick={() => void restore(item)}><Undo2 />恢复</button>
    </div>)}
    {loading && <p>正在加载…</p>}
    {!loading && !items.length && !error && <p>暂无归档会话</p>}
    {error && <p className="workbench-history-dialog__error" role="alert">{error}</p>}
    {hasMore && <button type="button" className="workbench-control" disabled={loading || !!pendingId} onClick={() => {
      setLoading(true);
      setPageStart(nextOffset.current);
    }}>加载更多</button>}
  </div>;
}
