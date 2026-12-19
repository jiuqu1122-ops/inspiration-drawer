import { open } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { openUrl } from '@tauri-apps/plugin-opener';
import { invoke } from '@tauri-apps/api/core';
import { isValidElement, type ReactElement, type ReactNode, type SetStateAction } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatAgentPanel } from './ChatAgentPanel';
import { GithubConnection } from './GithubConnection';
import { GithubSkillManager } from './GithubSkillManager';
import { makeInstalledSkillFixture, makeSkillInspectionFixture } from '../skills/githubSkillFixture';
import type { GithubSkillRequest } from '../skills/githubSkillClient';
import { CHAT_AGENT_KNOWLEDGE_EXTENSIONS, type ChatAgentKnowledgeFile } from '../skills/chatAgentKnowledge';
import { getSelectedChatSkill, loadChatSkills, loadSelectableChatSkills, saveChatSkill, setGithubChatSkills, type ChatSkill } from '../skills/chatSkills';

type Effect = () => void | (() => void);
type EditorFrame = { cursor: number; hooks: unknown[]; effects: Effect[] };
const ui = vi.hoisted(() => ({ frame: undefined as EditorFrame | undefined }));

// Drive the editor's React event handlers and retain its hook state in the Node test runner.
vi.mock('react', async original => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useId: () => ui.frame ? `field-${ui.frame.cursor++}` : react.useId(),
    useRef<T>(initial: T) {
      const frame = ui.frame;
      if (!frame) return react.useRef(initial);
      const index = frame.cursor++;
      return frame.hooks[index] ??= { current: initial };
    },
    useState<T>(initial: T | (() => T)) {
      const frame = ui.frame;
      if (!frame) return react.useState(initial);
      const index = frame.cursor++;
      if (!(index in frame.hooks)) frame.hooks[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
      return [frame.hooks[index], (next: SetStateAction<T>) => {
        frame.hooks[index] = typeof next === 'function' ? (next as (value: T) => T)(frame.hooks[index] as T) : next;
      }];
    },
    useEffect(effect: Effect, dependencies: readonly unknown[]) {
      if (!ui.frame) return react.useEffect(effect, dependencies);
      ui.frame.effects.push(effect);
    },
    useLayoutEffect(effect: Effect, dependencies: readonly unknown[]) {
      if (!ui.frame) return react.useLayoutEffect(effect, dependencies);
      ui.frame.effects.push(effect);
    },
  };
});
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }));
vi.mock('@tauri-apps/api/core', async original => ({ ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn() }));
vi.mock('../tools/dshWorkspaceTools', () => ({ discoverDshProjectSkill: vi.fn().mockResolvedValue(undefined), selectDshProjectSkill: vi.fn() }));

const storage = new Map<string, string>();
const setItem = vi.fn((key: string, value: string) => { storage.set(key, value); });
const file = (number: number, name: string): ChatAgentKnowledgeFile => ({
  id: `41d14e74419c4cb4bf0c${String(number).padStart(12, '0')}`, name, sizeBytes: 14, textBytes: 12,
});
const oldFile = file(1, '材料手册.docx');
const keepFile = { ...file(2, '参数表.xlsx'), warnings: ['其中一行缺失'] };
const newFile = file(3, '设计指南.MD');
const newPath = `D:\\资料\\${newFile.name}`;
const additionalFile = file(4, '规格.pdf');
const additionalPath = `D:/资料/${additionalFile.name}`;
const agent: ChatSkill = {
  id: 'agent', name: '材料核验助手', description: '核对材料证据', instructions: 'Verify evidence.',
  triggers: [], source: 'created', updatedAt: 0, conversionNotes: [], knowledgeFiles: [oldFile, keepFile],
};

beforeEach(() => {
  storage.clear();
  setItem.mockClear();
  vi.mocked(open).mockReset();
  vi.mocked(invoke).mockReset();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, removeItem: (key: string) => storage.delete(key), setItem });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

type NodeProps = {
  children?: ReactNode; 'aria-label'?: string; disabled?: boolean; onClick?: () => void | Promise<void>;
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  resumePreview?: boolean;
  onConnected?: () => void;
};

function nodes(node: ReactNode): ReactElement<NodeProps>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<NodeProps>(node)) return [];
  return [node, ...nodes(node.props.children)];
}

function label(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(label).join('');
  return isValidElement<NodeProps>(node) ? label(node.props.children) : '';
}

function editorUI(canvas = false, skill = agent) {
  saveChatSkill(skill);
  const onChange = vi.fn();
  const editor = panelUI(() => ChatAgentPanel({ conversationId: canvas ? 'canvas-chat' : 'main-chat', skills: loadSelectableChatSkills(),
    selectedSkill: skill, canvas, onClose: vi.fn(), onChange }));
  return { ...editor, onChange };
}

function panelUI(component: () => ReactNode) {
  const frame: EditorFrame = { cursor: 0, hooks: [], effects: [] };
  const render = () => {
    frame.cursor = 0;
    frame.effects = [];
    ui.frame = frame;
    try { return component(); } finally { ui.frame = undefined; }
  };
  render();
  const cleanups = frame.effects.map(effect => effect());
  const button = (name: string) => {
    const match = nodes(render()).find(({ type, props }) => type === 'button' && (props['aria-label'] ?? label(props.children)) === name);
    if (!match) throw new Error(`Missing button ${name}`);
    return match.props;
  };
  const click = (name: string) => {
    const { disabled, onClick } = button(name);
    expect(disabled).not.toBe(true);
    return onClick?.();
  };
  return {
    click, button, nodes: () => nodes(render()), text: () => label(render()), dispose: () => cleanups.forEach(cleanup => cleanup?.()),
    fill: (name: string, value: string) => {
      const field = nodes(render()).find(({ type, props }) => type === 'label' && label(props.children) === name);
      const input = nodes(field?.props.children).find(({ type }) => type === 'input' || type === 'textarea');
      if (!input?.props.onChange) throw new Error(`Missing field ${name}`);
      input.props.onChange({ target: { value } });
    },
  };
}

const managed = { configured: true, managed: true, connected: false };
const device = { sessionId: 'native-session', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 60, interval: 5 };
const githubRequests = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'github_skills_request')
  .map(([, args]) => (args as { request: GithubSkillRequest }).request);
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

it('connects GitHub only on click, observes poll backoff, and supports manual code entry and disconnect', async () => {
  vi.useFakeTimers();
  const onConnected = vi.fn();
  vi.mocked(invoke).mockResolvedValueOnce(managed).mockResolvedValueOnce(device)
    .mockResolvedValueOnce({ status: 'pending', interval: 5 }).mockResolvedValueOnce({ status: 'slow_down', interval: 10 })
    .mockResolvedValueOnce({ status: 'connected', login: 'fixture' }).mockResolvedValueOnce(null);
  const panel = panelUI(() => GithubConnection({ onConnected }));
  await tick();
  expect(panel.text()).toContain('匿名');
  expect(panel.text()).not.toContain('Client ID');
  expect(githubRequests()).toEqual([{ operation: 'github_status' }]);
  const connecting = panel.click('连接 GitHub');
  await tick(4999);
  expect(githubRequests()[1]).toEqual({ operation: 'github_start' });
  expect(githubRequests()).toHaveLength(2);
  expect(panel.text()).toContain(device.userCode);
  panel.click('复制验证码');
  panel.click('github.com/login/device');
  expect(writeText).toHaveBeenCalledExactlyOnceWith(device.userCode);
  expect(openUrl).toHaveBeenCalledExactlyOnceWith(device.verificationUri);
  await tick(15000);
  expect(githubRequests().slice(2)).toEqual(Array(2).fill({ operation: 'github_poll', session_id: device.sessionId }));
  expect(onConnected).not.toHaveBeenCalled();
  await tick(1);
  await connecting;
  expect(onConnected).toHaveBeenCalledOnce();
  expect(panel.text()).toContain('@fixture');
  expect(panel.text()).not.toContain(device.userCode);
  await panel.click('断开连接');
  expect(githubRequests().slice(-1)).toEqual([{ operation: 'github_disconnect' }]);
  expect(panel.text()).toContain('匿名');
  expect(setItem).not.toHaveBeenCalled();
  panel.dispose();
});

it('accepts only a public OAuth App ID in an unconfigured build and releases the session on unmount', async () => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockResolvedValueOnce({ configured: false, managed: false, connected: false })
    .mockResolvedValueOnce(device).mockResolvedValueOnce(null);
  const panel = panelUI(() => GithubConnection({ compact: true }));
  await tick();
  expect(panel.text()).toContain('Device Flow');
  for (const value of ['', 'ghp_' + '1'.repeat(36), 'a'.repeat(40), 'Iv' + '0'.repeat(18)]) {
    panel.fill('OAuth App Client ID', value);
    expect(panel.button('连接 GitHub').disabled).toBe(true);
  }
  panel.fill('OAuth App Client ID', 'a'.repeat(20));
  expect(panel.button('连接 GitHub').disabled).toBe(false);
  const id = 'Ov' + '2'.repeat(18);
  panel.fill('OAuth App Client ID', ` ${id} `);
  const connecting = panel.click('连接 GitHub');
  await tick();
  panel.dispose();
  await tick(60000);
  await connecting;
  expect(githubRequests().slice(1)).toEqual([
    { operation: 'github_start', client_id: id }, { operation: 'github_cancel', session_id: device.sessionId },
  ]);
  expect(setItem).not.toHaveBeenCalled();
});

it('re-authorizes a locally stored account after GitHub rejects its credential', async () => {
  vi.useFakeTimers();
  const onConnected = vi.fn();
  vi.mocked(invoke).mockResolvedValueOnce({ ...managed, connected: true, login: 'fixture' })
    .mockResolvedValueOnce(device).mockResolvedValueOnce({ status: 'connected', login: 'fixture' });
  const panel = panelUI(() => GithubConnection({ onConnected, authorizationExpired: true, resumePreview: true }));
  await tick();
  expect(panel.text()).toContain('授权已失效');
  const connecting = panel.click('重新授权');
  await tick();
  expect(panel.text()).toContain(device.userCode);
  await tick(5000);
  await connecting;
  expect(onConnected).toHaveBeenCalledOnce();
  expect(githubRequests().map(request => request.operation)).toEqual(['github_status', 'github_start', 'github_poll']);
  panel.dispose();
});

it('cancels a native session while a poll is in flight and ignores late results', async () => {
  vi.useFakeTimers();
  const onConnected = vi.fn();
  let complete!: (value: unknown) => void;
  vi.mocked(invoke).mockResolvedValueOnce(managed).mockResolvedValueOnce(device)
    .mockReturnValueOnce(new Promise(resolve => { complete = resolve; })).mockResolvedValue(null);
  const panel = panelUI(() => GithubConnection({ onConnected }));
  await tick();
  const connecting = panel.click('连接 GitHub');
  await tick(5000);
  panel.click('取消授权');
  expect(githubRequests()[3]).toEqual({ operation: 'github_cancel', session_id: device.sessionId });
  complete({ status: 'connected', login: 'too-late' });
  await connecting;
  expect(onConnected).not.toHaveBeenCalled();
  expect(panel.text()).not.toContain('too-late');
  panel.dispose();
});

it('clears an expired device prompt and lets the user start again', async () => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockResolvedValueOnce(managed).mockResolvedValueOnce({ ...device, expiresIn: 5 }).mockResolvedValueOnce(null);
  const panel = panelUI(() => GithubConnection({}));
  await tick();
  const connecting = panel.click('连接 GitHub');
  await tick(5000);
  await connecting;
  expect(githubRequests()[2].operation).toBe('github_cancel');
  expect(panel.text()).toContain('已过期');
  expect(panel.button('连接 GitHub').disabled).toBe(false);
  panel.dispose();
});

it.each(['GitHub 匿名 API 额度已用完', 'GitHub 账号 API 额度已用完', 'GitHub 授权已失效'])(
  'offers login for %s and retries only the same inspection once', async message => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockResolvedValueOnce([]).mockRejectedValueOnce(message).mockRejectedValueOnce(message);
    const panel = panelUI(() => GithubSkillManager({ open: true, conversationId: 'chat', onChange: vi.fn(), onOpenChange: vi.fn() }));
    await tick();
    expect(panel.button('GitHub 连接').disabled).toBe(false);
    panel.fill('公开仓库或技能目录链接', 'https://github.com/fixture/skills');
    panel.fill('ref（可选）', ' feature/design ');
    panel.fill('技能目录（可选）', 'skills/design');
    panel.nodes().find(n => n.type === 'form')!.props.onSubmit!({ preventDefault: vi.fn() });
    await tick();
    const connection = () => panel.nodes().find(n => n.type === GithubConnection)!.props;
    expect(connection().resumePreview).toBe(true);
    expect(githubRequests().map(request => request.operation)).toEqual(['list', 'inspect']);
    connection().onConnected!();
    await tick();
    expect(connection().resumePreview).toBe(false);
    connection().onConnected!();
    await tick();
    expect(githubRequests().slice(1)).toEqual(Array(2).fill({
      operation: 'inspect', source: { url: 'https://github.com/fixture/skills', reference: 'feature/design', directory: 'skills/design' },
    }));
    panel.dispose();
  },
);

it('previews a public repository without requiring or starting GitHub authentication', async () => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockResolvedValueOnce([]).mockResolvedValueOnce(makeSkillInspectionFixture());
  const panel = panelUI(() => GithubSkillManager({ open: true, conversationId: 'chat', onChange: vi.fn(), onOpenChange: vi.fn() }));
  await tick();
  panel.fill('公开仓库或技能目录链接', 'https://github.com/fixture/skills');
  panel.nodes().find(n => n.type === 'form')!.props.onSubmit!({ preventDefault: vi.fn() });
  await tick();
  expect(panel.text()).toContain('确认安装');
  expect(githubRequests().map(request => request.operation)).toEqual(['list', 'inspect']);
  panel.dispose();
});

it('drops a deferred preview when the source form changes during authorization', async () => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockResolvedValueOnce([]).mockRejectedValueOnce('GitHub 限流 HTTP 429');
  const panel = panelUI(() => GithubSkillManager({ open: true, conversationId: 'chat', onChange: vi.fn(), onOpenChange: vi.fn() }));
  await tick();
  const form = () => panel.nodes().find(n => n.type === 'form')!.props;
  panel.fill('公开仓库或技能目录链接', 'https://github.com/fixture/skills');
  form().onSubmit!({ preventDefault: vi.fn() });
  await tick();
  const onConnected = panel.nodes().find(n => n.type === GithubConnection)!.props.onConnected!;
  panel.fill('ref（可选）', 'another');
  form().onChange!({ target: { value: 'another' } });
  onConnected();
  await tick();
  expect(githubRequests().map(request => request.operation)).toEqual(['list', 'inspect']);
  panel.dispose();
});

it('rechecks the installed ref after authorization without installing an update', async () => {
  vi.useFakeTimers();
  const installed = makeInstalledSkillFixture();
  vi.mocked(invoke).mockResolvedValueOnce([installed]).mockRejectedValueOnce('GitHub 授权已失效')
    .mockResolvedValueOnce({ ...makeSkillInspectionFixture(), commit: '2'.repeat(40) });
  const panel = panelUI(() => GithubSkillManager({ open: true, conversationId: 'chat', onChange: vi.fn(), onOpenChange: vi.fn() }));
  try {
    await tick();
    panel.click('Fixture skill已启用 · ' + installed.package.commit.slice(0, 12));
    panel.click('检查更新');
    await tick();
    panel.nodes().find(n => n.type === GithubConnection)!.props.onConnected!();
    await tick();
    expect(panel.text()).toContain('确认更新');
    expect(githubRequests().slice(1)).toEqual(Array(2).fill({
      operation: 'inspect', source: { url: 'https://github.com/fixture/skills', reference: installed.package.originalRef, directory: installed.package.directory },
    }));
  } finally { panel.dispose(); setGithubChatSkills([]); }
});

it('shows a saved and selected local agent in main Chat while keeping project imports scoped', () => {
  const saved: ChatSkill = { id: 'agent', name: '材料核验助手', description: '核对材料证据', instructions: 'Verify evidence.',
    triggers: [], source: 'created', updatedAt: 0, conversionNotes: [] };
  const project: ChatSkill = { ...saved, id: 'canvas-copy', name: '画布项目技能', source: 'imported', sourceFile: 'project:SKILL.md' };
  const html = renderToStaticMarkup(<ChatAgentPanel conversationId="main-chat" skills={[saved, project]} selectedSkill={saved}
    canvas={false} onChange={vi.fn()} onClose={vi.fn()} />);
  expect(html).toMatch(/aria-pressed="true"[^>]*>.*?<strong>材料核验助手<\/strong>/);
  expect(html).toContain('新建智能体');
  expect(html).not.toContain(project.name);
});

it.each([false, true])('selects the read-only bundled Rhino skill just for this conversation (canvas %s)', canvas => {
  const panel = editorUI(canvas);
  const skill = loadSelectableChatSkills().find(item => item.source === 'builtin')!;
  const id = canvas ? 'canvas-chat' : 'main-chat';
  expect(skill.name).toBe('Rhino 产品建模与验收');
  expect(() => panel.button('编辑' + skill.name)).toThrow('Missing button');
  expect(() => panel.button('删除' + skill.name)).toThrow('Missing button');
  panel.click(skill.name + '内置 · ' + skill.description);
  expect(getSelectedChatSkill(id)).toEqual(skill);
  expect(getSelectedChatSkill('another-chat')).toBeUndefined();
  panel.click('通用 Chat');
  expect(getSelectedChatSkill(id)).toBeUndefined();
  panel.dispose();
});

it.each([false, true])('offers installed GitHub skills directly in the picker (canvas %s)', canvas => {
  const skill: ChatSkill = { ...agent, id: 'github-example', name: 'blender-expert', description: '', source: 'github' };
  setGithubChatSkills([skill, { ...skill, id: 'off', name: 'disabled-skill', disabled: true }]);
  try {
    const panel = editorUI(canvas);
    panel.click(skill.name);
    expect(getSelectedChatSkill(canvas ? 'canvas-chat' : 'main-chat')?.id).toBe(skill.id);
    expect(getSelectedChatSkill('another-chat')).toBeUndefined();
    expect(panel.button('disabled-skill已禁用').disabled).toBe(true);
    expect(panel.text()).toContain('管理 GitHub 技能');
    expect(() => panel.button('编辑blender-expert')).toThrow('Missing button');
    panel.dispose();
  } finally {
    setGithubChatSkills([]);
  }
});

it.each([false, true])('only imports and stores the edited knowledge list on Save (canvas %s)', async canvas => {
  const editor = editorUI(canvas);
  await editor.click(`编辑${agent.name}`);
  expect(editor.text()).toContain('知识库文件2 / 12');
  expect(editor.text()).toContain(oldFile.name);
  expect(editor.text()).toContain('其中一行缺失');
  vi.mocked(open).mockResolvedValueOnce([newPath, additionalPath, newPath]);
  await editor.click('添加文件');
  expect(open).toHaveBeenCalledWith({ multiple: true, title: '添加知识库文件', filters: [
    { name: '知识库文档', extensions: CHAT_AGENT_KNOWLEDGE_EXTENSIONS },
  ] });
  expect(editor.text()).toContain('知识库文件4 / 12');
  expect(editor.text()).toContain(`${newFile.name}待保存`);
  expect(editor.text()).toContain(`${additionalFile.name}待保存`);
  editor.click(`移除 ${oldFile.name}`);
  editor.click(`移除 ${additionalFile.name}`);
  expect(invoke).not.toHaveBeenCalled();
  expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([oldFile, keepFile]);

  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'chat_agent_knowledge_import') {
      expect(args).toEqual({ path: newPath });
      return newFile as never;
    }
    expect(command).toBe('chat_agent_knowledge_remove');
    expect(args).toEqual({ fileIds: [oldFile.id] });
    expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([keepFile, newFile]);
    return undefined as never;
  });
  await editor.click('保存智能体');
  expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([keepFile, newFile]);
  expect(editor.onChange).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('leaves original files and metadata untouched when cancelling edits', async () => {
  const editor = editorUI();
  editor.click(`编辑${agent.name}`);
  editor.click(`移除 ${oldFile.name}`);
  vi.mocked(open).mockResolvedValueOnce([newPath]);
  await editor.click('添加文件');
  editor.click('取消');
  expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([oldFile, keepFile]);
  expect(editor.onChange).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it('saves newly selected files with a new local agent', async () => {
  const editor = editorUI();
  editor.click('新建智能体');
  editor.fill('名称', '质量标准助手');
  editor.fill('技能指令', '查询已验证的质量标准。');
  vi.mocked(open).mockResolvedValueOnce([newPath, additionalPath]);
  await editor.click('添加文件');
  expect(loadChatSkills()).toEqual([agent]);
  vi.mocked(invoke).mockResolvedValueOnce(newFile).mockResolvedValueOnce(additionalFile);
  await editor.click('保存智能体');
  expect(loadChatSkills()).toEqual([
    expect.objectContaining({ name: '质量标准助手', knowledgeFiles: [newFile, additionalFile] }),
    agent,
  ]);
});

it('can open a saved document and keeps pending documents in the draft', async () => {
  const editor = editorUI();
  editor.click(`编辑${agent.name}`);
  vi.mocked(open).mockResolvedValueOnce([newPath]);
  await editor.click('添加文件');
  expect(() => editor.button(`打开 ${newFile.name}`)).toThrow('Missing button');

  await editor.click(`打开 ${keepFile.name}`);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_agent_knowledge_open', { fileId: keepFile.id });
  vi.mocked(invoke).mockRejectedValueOnce('文件副本不可用');
  await editor.click(`打开 ${oldFile.name}`);
  expect(editor.text()).toContain(`无法打开“${oldFile.name}”。文件副本不可用`);
  expect(editor.text()).toContain(`${newFile.name}待保存`);
  expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([oldFile, keepFile]);
});

it('cleans up imported files if metadata save fails and keeps the draft for retry', async () => {
  const editor = editorUI();
  editor.click(`编辑${agent.name}`);
  editor.click(`移除 ${oldFile.name}`);
  vi.mocked(open).mockResolvedValueOnce([newPath]);
  await editor.click('添加文件');
  vi.mocked(invoke).mockResolvedValueOnce(newFile).mockResolvedValueOnce(undefined);
  setItem.mockImplementationOnce(() => { throw new Error('本地存储已满'); });
  await editor.click('保存智能体');
  expect(invoke).toHaveBeenNthCalledWith(2, 'chat_agent_knowledge_remove', { fileIds: [newFile.id] });
  expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([oldFile, keepFile]);
  expect(editor.text()).toContain('本地存储已满');
  expect(editor.text()).toContain(`${newFile.name}待保存`);
  expect(editor.onChange).not.toHaveBeenCalled();

  const retriedFile = file(5, newFile.name);
  vi.mocked(invoke).mockResolvedValueOnce(retriedFile).mockResolvedValueOnce(undefined);
  await editor.click('保存智能体');
  expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([keepFile, retriedFile]);
  expect(invoke).toHaveBeenNthCalledWith(4, 'chat_agent_knowledge_remove', { fileIds: [oldFile.id] });
});

it('cleans up a partial import if a second file fails', async () => {
  const editor = editorUI();
  editor.click(`编辑${agent.name}`);
  vi.mocked(open).mockResolvedValueOnce([newPath, additionalPath]);
  await editor.click('添加文件');
  vi.mocked(invoke).mockResolvedValueOnce(newFile).mockRejectedValueOnce('无法读取文件');
  await editor.click('保存智能体');
  expect(invoke).toHaveBeenNthCalledWith(3, 'chat_agent_knowledge_remove', { fileIds: [newFile.id] });
  expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([oldFile, keepFile]);
  expect(editor.text()).toContain(`无法导入“${additionalFile.name}”`);
});

it('disables Save during file import and rolls it back when the editor unmounts', async () => {
  const editor = editorUI();
  editor.click(`编辑${agent.name}`);
  vi.mocked(open).mockResolvedValueOnce([newPath]);
  await editor.click('添加文件');
  let finishImport!: (file: ChatAgentKnowledgeFile) => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => { finishImport = resolve; }));
  const saving = editor.click('保存智能体');
  expect(editor.button('保存智能体').disabled).toBe(true);
  expect(editor.text()).toContain('正在保存智能体和知识库文件');
  editor.dispose();
  finishImport(newFile);
  await saving;
  expect(invoke).toHaveBeenNthCalledWith(2, 'chat_agent_knowledge_remove', { fileIds: [newFile.id] });
  expect(loadChatSkills()[0]?.knowledgeFiles).toEqual([oldFile, keepFile]);
  expect(editor.onChange).not.toHaveBeenCalled();
});

it('removes unreferenced native files only after successfully deleting the agent metadata', async () => {
  const editor = editorUI();
  saveChatSkill({ ...agent, id: 'second-agent', name: '另一个智能体', knowledgeFiles: [keepFile] });
  editor.click(`删除${agent.name}`);
  setItem.mockImplementationOnce(() => { throw new Error('智能体存储不可用'); });
  await editor.click('删除');
  expect(loadChatSkills().some(skill => skill.id === agent.id)).toBe(true);
  expect(invoke).not.toHaveBeenCalled();

  vi.mocked(invoke).mockImplementation(async () => {
    expect(loadChatSkills().some(skill => skill.id === agent.id)).toBe(false);
    return undefined as never;
  });
  await editor.click('删除');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_agent_knowledge_remove', { fileIds: [oldFile.id] });
});

it('keeps the draft when the picker fails or a selection exceeds the per-agent limit', async () => {
  const editor = editorUI(false, { ...agent, knowledgeFiles: Array.from({ length: 11 }, (_, index) => file(index + 10, `参考${index}.md`)) });
  editor.click(`编辑${agent.name}`);
  vi.mocked(open).mockRejectedValueOnce('无法打开选择窗口');
  await editor.click('添加文件');
  expect(editor.text()).toContain('无法打开选择窗口');
  vi.mocked(open).mockResolvedValueOnce([newPath, additionalPath]);
  await editor.click('添加文件');
  expect(editor.text()).toContain('每个智能体最多可添加 12 个知识库文件');
  expect(editor.text()).toContain('知识库文件11 / 12');
  vi.mocked(open).mockResolvedValueOnce([newPath]);
  await editor.click('添加文件');
  expect(editor.button('添加文件').disabled).toBe(true);
  expect(editor.text()).toContain('知识库文件12 / 12');
  expect(invoke).not.toHaveBeenCalled();
});
