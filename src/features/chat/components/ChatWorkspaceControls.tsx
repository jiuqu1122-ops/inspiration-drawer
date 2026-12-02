import { Blocks, Check, ChevronDown, Eye, Folder, FolderOpen, FolderPen, FolderPlus, KeyRound, Layers, ListChecks, Plus, Search, Target, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { WorkspacePermission, WorkspacePreferences } from '../runtime/chatWorkspace';

const modes = [
  { value: 'standard', label: '标准模式', description: '查找资料、处理文件和编写代码。', icon: Layers },
  { value: 'creator', label: '创造模式', description: '开发界面、插件和自动化。', icon: Blocks },
] as const;

const permissions = [
  { value: 'read_only', label: '仅可查看', description: '项目命令和文件写入不可用。可检索信息、读取文件和检查窗口。', icon: Eye },
  { value: 'workspace', label: '工作区内修改', description: '允许编辑项目文件并运行受工作区限制的命令。', icon: FolderPen },
  { value: 'full', label: '完全权限', description: '允许读写本机文件、运行命令和操作窗口。本机工具按此会话授权直接执行。', icon: KeyRound },
] as const;

export function ChatWorkspaceControls({ busy, projectPath, projectName, projects, preferences, onMode, onProject, onAddFolder, onNewProject, onGoal, onPlan, agent, git }: {
  busy: boolean;
  projectPath: string;
  projectName: string;
  projects: string[];
  preferences: WorkspacePreferences;
  onMode: (mode: WorkspacePreferences['mode']) => void;
  onProject: (project: string) => void;
  onAddFolder: () => void;
  onNewProject: (anchor: HTMLElement) => void;
  onGoal: () => void;
  onPlan: () => void;
  agent?: ReactNode;
  git?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const popover = useRef<HTMLDivElement>(null);
  const projectPicker = useRef<HTMLDivElement>(null);
  const projectButton = useRef<HTMLButtonElement>(null);
  useDismissWorkspaceMenu(open, popover, setOpen);
  useDismissWorkspaceMenu(projectsOpen, projectPicker, setProjectsOpen);
  const currentMode = modes.find(mode => mode.value === preferences.mode) ?? modes[0];
  const ModeIcon = currentMode.icon;
  return <div className="chat-workspace-context">
    <div className="chat-workspace-picker" ref={projectPicker}>
      <button type="button" ref={projectButton} disabled={busy} className="chat-workspace-context__project" aria-expanded={projectsOpen}
        onClick={() => { setQuery(''); setProjectsOpen(!projectsOpen); }} title={projectPath || projectName || '选择工作区'} aria-label="选择工作区">
        <FolderOpen size={14} /><span>{projectName || projectPath.split(/[\\/]/).filter(Boolean).pop() || '选择工作区'}</span><ChevronDown size={11} />
      </button>
      {projectsOpen && <div className="chat-workspace-menu chat-workspace-projects" role="group" aria-label="工作区项目">
        {projects.length > 0 && <>
          <label className="chat-workspace-projects__search"><Search size={13} /><input type="search" aria-label="搜索项目" placeholder="搜索项目" autoFocus value={query} onChange={event => setQuery(event.currentTarget.value)} /></label>
          <div className="chat-workspace-projects__list">
            {projects.filter(project => project.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(project =>
              <button key={project} type="button" aria-pressed={project === projectName} title={project} onClick={() => { setProjectsOpen(false); onProject(project); }}>
                <Folder size={14} /><span>{project}</span>{project === projectName && <Check size={13} />}
              </button>)}
          </div>
        </>}
        <button type="button" onClick={() => { setProjectsOpen(false); onAddFolder(); }}><FolderPlus size={14} /><span>添加项目文件夹</span></button>
        <button type="button" onClick={() => { setProjectsOpen(false); if (projectButton.current) onNewProject(projectButton.current); }}><Plus size={14} /><span>新建项目</span></button>
        <button type="button" aria-pressed={!projectName && !projectPath} onClick={() => { setProjectsOpen(false); onProject(''); }}>
          <X size={14} /><span>不在项目中工作</span>{!projectName && !projectPath && <Check size={13} />}
        </button>
      </div>}
    </div>
    <div className="chat-workspace-picker" ref={popover}>
      <button type="button" disabled={busy} onClick={() => setOpen(!open)} aria-expanded={open} aria-label="会话模式">
        <ModeIcon size={14} aria-hidden="true" /><span>{currentMode.label}</span><ChevronDown size={11} />
      </button>
      {open && <div className="chat-workspace-menu">
        {modes.map(({ value, label, description, icon: Icon }) => <button type="button" key={value}
          aria-pressed={currentMode.value === value} onClick={() => { onMode(value); setOpen(false); }}>
          <Icon size={15} aria-hidden="true" />
          <span><strong>{label}</strong><small>{description}</small></span>
          {currentMode.value === value && <Check size={13} aria-hidden="true" />}
        </button>)}
      </div>}
    </div>
    {agent}
    {git}
    {preferences.planning && <button type="button" className="is-active" disabled={busy} onClick={onPlan} title="退出计划模式"><ListChecks size={14} />计划中<X size={11} /></button>}
    {preferences.goal && <button type="button" disabled={busy} onClick={onGoal} title={preferences.goal}><Target size={14} /><span>目标</span></button>}
  </div>;
}

export function ChatPermissionPicker({ open, onOpen, permission, onChange, disabled, planning }: {
  open: boolean;
  onOpen: (open: boolean) => void;
  permission: WorkspacePermission;
  onChange: (permission: WorkspacePermission) => void;
  disabled: boolean;
  planning: boolean;
}) {
  const popover = useRef<HTMLDivElement>(null);
  useDismissWorkspaceMenu(open, popover, onOpen);
  const current = permissions.find(item => item.value === (planning ? 'read_only' : permission)) ?? permissions[1];
  const CurrentIcon = current.icon;
  return <div className="chat-workspace-picker chat-workspace-permission" ref={popover}>
    <button type="button" disabled={disabled} aria-label="会话权限" aria-expanded={open}
      data-permission={current.value} onClick={() => onOpen(!open)}>
      <CurrentIcon size={14} aria-hidden="true" /><span>{current.label}</span><ChevronDown size={11} />
    </button>
    {open && <div className="chat-workspace-menu">
      {planning && <p>计划模式下仅可查看。选择可修改的权限会退出计划模式。</p>}
      {permissions.map(({ value, label, description, icon: Icon }) => <button type="button" key={value} aria-pressed={current.value === value}
        data-permission={value}
        onClick={() => { if (current.value !== value) onChange(value); onOpen(false); }}>
        <Icon size={15} aria-hidden="true" />
        <span><strong>{label}</strong><small>{description}</small></span>{current.value === value && <Check size={13} aria-hidden="true" />}
      </button>)}
    </div>}
  </div>;
}

function useDismissWorkspaceMenu(open: boolean, ref: { current: HTMLDivElement | null }, close: (open: boolean) => void) {
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) close(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(false); };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape);
    };
  }, [open, ref, close]);
}
