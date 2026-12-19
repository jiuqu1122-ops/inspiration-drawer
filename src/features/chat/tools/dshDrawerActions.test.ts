import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDshProductRegistry } from './dshProductRegistry';
import { createInspirationChatToolExecutor } from './inspirationChatToolExecutor';
import { routeChatToolCall } from './chatToolRouter';
import { getCanvasInstalledChatSkill } from '../skills/chatSkills';
import { isDshCanvasPluginEnabled } from './dshCanvasPlugins';
import type { ChatMessage } from '../model/chatTypes';
import { executeDrawerAgentTool } from '../../appAgent/tools/drawerAgentToolActions';
import { readChatWorkbenchModule } from './chatWorkbenchActions';
import { isChatPluginInstallRequest } from './dshChatPluginInstall';
import { drawerActionPermission } from './dshDrawerActions';

afterEach(() => vi.unstubAllGlobals());

const desktop = { executionSource: 'desktop', conversationId: 'drawer-c', messageId: 'assistant', permission: 'workspace' } as const;
const context = { userText: '整理文件夹', conversationId: desktop.conversationId, messageId: desktop.messageId, executionSource: 'desktop' as const, recentMessages: [] };
const registry = (overrides: Partial<Parameters<typeof buildDshProductRegistry>[0]> = {}) =>
  buildDshProductRegistry({ ...desktop, drawerActionsEnabled: true, ...overrides }).tools.map(tool => tool.function.name);
function executor() {
  const executeExistingTool = vi.fn(async () => ({ saved: true }));
  const invoke = createInspirationChatToolExecutor({ executeExistingTool, createFile: vi.fn(), generateMedia: vi.fn(), searchWeb: vi.fn(), listWorkflowDescriptors: () => [] });
  return { invoke, executeExistingTool };
}

describe('DSH desktop product actions', () => {
  it('registers actual desktop actions within the selected surface and permission', () => {
    expect(registry()).toEqual(expect.arrayContaining(['calendar_manage', 'drawer_manage', 'drawer_plan_organization', 'canvas_connect_nodes']));
    expect(registry({ planning: true })).toContain('drawer_plan_organization');
    expect(registry({ planning: true })).not.toContain('calendar_manage');
    expect(registry({ executionSource: 'rhino' })).not.toContain('drawer_manage');
    expect(registry({ drawerActionsEnabled: false })).not.toContain('canvas_add_text');
    expect(registry()).not.toContain('canvas_create_text_agent');
    expect(registry({ canvasTargetAvailable: true })).toContain('canvas_create_text_agent');
  });
  it('creates a desktop note and stores a timed calendar event through the chat tool routes', async () => {
    const day = new Date(2026, 10, 30).getTime();
    const startAt = new Date(2026, 10, 30, 15, 30).getTime();
    const setItems = vi.fn();
    const createFloatingNote = vi.fn(async () => ({ noteLabel: 'note_2' }));
    const syncCalendarScheduleSnapshot = vi.fn();
    const actions = {
      selectedIds: [], parseAgentDate: () => day, calendarEvents: [],
      CALENDAR_NEW_NOTE_TARGET: '__new_calendar_schedule_note__',
      calendarTargetNoteLabel: '__new_calendar_schedule_note__', agentCalendarTagFilter: 'untagged',
      ensureCalendarScheduleNote: () => ({ label: 'note_1', snapshot: { itemId: 'calendar-item', scheduleItems: [] } }),
      createAssetId: () => 'new-note', pushDrawerUndoSnapshot: vi.fn(), createFloatingNote,
      setItems, syncCalendarScheduleSnapshot, setCalendarTargetNoteLabel: vi.fn(), setCalendarSelectedDate: vi.fn(), setCalendarMonth: vi.fn(),
    } as unknown as Parameters<typeof executeDrawerAgentTool>[0];
    const native = createInspirationChatToolExecutor({ executeExistingTool: (name, args, options) => executeDrawerAgentTool(actions, name, args, options),
      createFile: vi.fn(), generateMedia: vi.fn(), searchWeb: vi.fn(), listWorkflowDescriptors: () => [] });
    const request = { context, executor: native, workspacePermission: 'workspace' as const };
    await expect(routeChatToolCall({ ...request, name: 'drawer_manage', args: { action: 'create_text_note', name: '三校', content: '核对样稿' } }))
      .resolves.toMatchObject({ result: { itemId: 'new-note', noteLabel: 'note_2' } });
    expect(createFloatingNote).toHaveBeenCalledWith(expect.objectContaining({ name: '三校', content: '核对样稿', type: 'text' }), expect.anything());
    expect(setItems.mock.calls[0][0]([])).toEqual([expect.objectContaining({ id: 'new-note', content: '核对样稿' })]);
    await expect(routeChatToolCall({ ...request, name: 'calendar_manage', args: { action: 'add_schedule', text: '评审', date: '2026-11-30', time: '15:30' } }))
      .resolves.toMatchObject({ result: { startAt, allDay: false, text: '评审' } });
    expect(syncCalendarScheduleSnapshot).toHaveBeenCalledWith('note_1', expect.objectContaining({
      noteMode: 'schedule', scheduleItems: [expect.objectContaining({ startAt, text: '评审', allDay: false })],
    }));
  });

  it('allows navigation only to built-in modules and requires a direct request for archive installation', () => {
    expect(readChatWorkbenchModule('calendar')).toBe('calendar');
    expect(() => readChatWorkbenchModule('file:///arbitrary')).toThrow();
    expect(isChatPluginInstallRequest('我能不能直接让你帮我装这个插件？')).toBe(true);
    expect(isChatPluginInstallRequest('看看这个插件的安装说明')).toBe(false);
    expect(isChatPluginInstallRequest('先别安装这个插件')).toBe(false);
    expect(isChatPluginInstallRequest('不需要你帮我安装插件')).toBe(false);
    expect(isChatPluginInstallRequest('先不要把附件安装到插件管理器')).toBe(false);
  });

  it('uses the existing product executor with original arguments and requires approval for a destructive action', async () => {
    const { invoke, executeExistingTool } = executor();
    const base = { name: 'drawer_manage', args: { action: 'delete_items', targetIds: ['demo-id'] }, context, executor: invoke, workspacePermission: 'full' as const, approvalMode: 'auto' as const };
    expect(await routeChatToolCall(base)).toMatchObject({ requiresApproval: true });
    expect(executeExistingTool).not.toHaveBeenCalled();
    expect(await routeChatToolCall({ ...base, approved: true })).toMatchObject({ requiresApproval: false, result: { saved: true } });
    expect(executeExistingTool).toHaveBeenCalledExactlyOnceWith('drawer_manage', base.args, { userRequest: context.userText });
  });
  it('requires an explicit scope for direct removal and preserves lower permission checks', () => {
    expect(drawerActionPermission('canvas_manage', { action: 'clear_canvas' }, 'full', '清空画布', 'auto'))
      .toMatchObject({ riskLevel: 'destructive', requiresConfirmation: false });
    expect(drawerActionPermission('canvas_manage', { action: 'clear_canvas' }, 'workspace', '清空画布', 'auto').requiresConfirmation).toBe(true);
    expect(drawerActionPermission('canvas_manage', { action: 'clear_canvas' }, 'full', '如何清空画布？').requiresConfirmation).toBe(true);
    expect(() => drawerActionPermission('canvas_manage', { action: 'clear_canvas' }, 'full', '不要清空画布')).toThrow('保留现有内容');
    const remove = { action: 'delete_nodes', targetIds: ['node-1'] };
    expect(drawerActionPermission('canvas_manage', remove, 'full', '请删除节点 node-1').requiresConfirmation).toBe(false);
    expect(drawerActionPermission('canvas_manage', remove, 'full', '请删除节点 node-12').requiresConfirmation).toBe(true);
    expect(drawerActionPermission('canvas_manage', { ...remove, targetIds: ['node-1', 'extra'] }, 'full', '删除节点 node-1').requiresConfirmation).toBe(true);
    expect(drawerActionPermission('calendar_manage', { action: 'delete_schedule', scheduleId: 's-3' }, 'full', '删除日程 s-3').requiresConfirmation).toBe(false);
    expect(drawerActionPermission('drawer_manage', { action: 'delete_items', targetIds: ['a', 'b'] }, 'full', '删除素材 a、b').requiresConfirmation).toBe(false);
    expect(() => drawerActionPermission('canvas_run_workflow', { nodeIds: ['workflow-node'] }, 'read_only', '运行工作流', 'auto')).toThrow();
  });
  it('matches an explicit organization request to the most recent preview for this conversation', () => {
    const preview: ChatMessage = { id: 'plan', role: 'assistant', status: 'completed', conversationId: context.conversationId,
      content: '', createdAt: 0, attachments: [], toolCalls: [{ id: 'preview', toolName: 'drawer_plan_organization',
        createdAt: 0, messageId: 'plan', argumentsJson: '{}', status: 'completed', resultJson: '{"planId":"p1"}' }] };
    const request = (planId: string, msg = preview) => drawerActionPermission('drawer_apply_organization', { planId }, 'full',
      '执行刚才的整理计划', 'ask', { ...context, recentMessages: [msg] }).requiresConfirmation;
    expect(request('p1')).toBe(false);
    expect(request('p2')).toBe(true);
    expect(request('p1', { ...preview, conversationId: 'other' })).toBe(true);
    expect(drawerActionPermission('drawer_apply_organization', { planId: 'p1' }, 'workspace', '执行整理计划 p1').requiresConfirmation).toBe(true);
  });
  it('enforces read-only mode and rejects attempts to run paid nodes through an editing action', async () => {
    const { invoke, executeExistingTool } = executor();
    const request = { context, executor: invoke, name: 'canvas_manage', args: { action: 'run_nodes', targetIds: ['demo-id'] }, approved: true };
    await expect(routeChatToolCall({ ...request, workspacePermission: 'full' })).rejects.toThrow();
    await expect(routeChatToolCall({ ...request, args: { action: 'select_nodes', targetIds: ['demo-id'] }, workspacePermission: 'read_only' })).rejects.toThrow();
    expect(executeExistingTool).not.toHaveBeenCalled();
  });

  it('creates the requested instructions as a real canvas node without automatically running it', async () => {
    const executeExistingTool = vi.fn().mockResolvedValue({ nodeId: 'new-text-node' });
    const execute = createInspirationChatToolExecutor({ executeExistingTool, getActiveCanvasId: () => 'bound-canvas',
      createFile: vi.fn(), generateMedia: vi.fn(), searchWeb: vi.fn(), listWorkflowDescriptors: () => [] });
    const prompt = '根据输入逐条核对资料，输出带来源的摘要和检查清单。';
    const request = { name: 'canvas_create_text_agent', args: { prompt }, context: { ...context, canvasId: 'bound-canvas' },
      executor: execute, workspacePermission: 'full' as const, approvalMode: 'auto' as const };
    await expect(routeChatToolCall({ ...request, args: { ...request.args, autoRun: true } })).rejects.toThrow();
    await expect(routeChatToolCall(request)).resolves.toMatchObject({ result: { nodeId: 'new-text-node', canvasId: 'bound-canvas' } });
    expect(executeExistingTool).toHaveBeenCalledExactlyOnceWith(request.name, { prompt, autoRun: false }, { userRequest: context.userText });
  });

  it('runs one existing workflow on the bound canvas without a cost confirmation and reports only this run', async () => {
    const workflow = (status: 'idle' | 'success') => ({ id: 'workflow-node', item: { name: 'Sample workflow' },
      ai: { type: 'workflow', status, workflowRuntime: [] } }) as unknown as import('../../canvasModel').CanvasImageItem;
    let canvas = 'test-canvas';
    const items = [workflow('success')];
    const executeExistingTool = vi.fn(async (_name, _args, options) => {
      options.verifyCanvasTarget();
      canvas = 'other-canvas';
      return { requestedNodeId: 'workflow-node', nodeId: 'fresh-copy', status: 'success' };
    });
    const execute = createInspirationChatToolExecutor({ executeExistingTool, getCanvasItems: () => items,
      getActiveCanvasId: () => canvas, createFile: vi.fn(), generateMedia: vi.fn(), searchWeb: vi.fn(), listWorkflowDescriptors: () => [] });
    const base = { name: 'canvas_run_workflow', args: { nodeIds: ['workflow-node'] }, context: { ...context, canvasId: canvas },
      executor: execute, workspacePermission: 'full' as const, approvalMode: 'auto' as const };
    expect(registry()).not.toContain(base.name);
    expect(registry({ canvasTargetAvailable: true })).toContain(base.name);
    canvas = 'other-canvas';
    await expect(routeChatToolCall({ ...base, workspacePermission: 'workspace' })).rejects.toThrow('画布已切换');
    expect(executeExistingTool).not.toHaveBeenCalled();
    canvas = 'test-canvas';
    await expect(routeChatToolCall({ ...base, workspacePermission: 'workspace' })).resolves.toMatchObject({ requiresApproval: false,
      result: { canvasId: 'test-canvas', nodeId: 'fresh-copy', status: 'success' },
    });
    expect(executeExistingTool).toHaveBeenCalledExactlyOnceWith('canvas_run_workflow', base.args,
      { userRequest: context.userText, verifyCanvasTarget: expect.any(Function) });
  });

  it('installs a DSH Skill from a verified receipt for only the bound canvas', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => values.set(k, v), removeItem: (k: string) => values.delete(k) });
    let active = 'canvas-a';
    const execute = createInspirationChatToolExecutor({ executeExistingTool: vi.fn(), getActiveCanvasId: () => active,
      createFile: vi.fn(), generateMedia: vi.fn(), searchWeb: vi.fn(), listWorkflowDescriptors: () => [] });
    const skillId = 'project:verified';
    const message: ChatMessage = { id: 'original', conversationId: context.conversationId, role: 'assistant', content: '',
      status: 'completed', createdAt: 0, attachments: [], toolCalls: [{
        id: 'verified', messageId: 'original', toolName: 'skill', status: 'completed', createdAt: 0, argumentsJson: '{}',
        resultJson: JSON.stringify({ name: 'evidence-review', source: 'project-skill', installationId: skillId, content: 'Check original evidence.' }),
      }] };
    const base = { name: 'canvas_install_skill', args: { skillId }, context: { ...context, canvasId: active, recentMessages: [message] },
      executor: execute, workspacePermission: 'full' as const, approvalMode: 'auto' as const };
    expect(await routeChatToolCall(base)).toMatchObject({ requiresApproval: true });
    active = 'canvas-b';
    await expect(routeChatToolCall({ ...base, approved: true })).rejects.toThrow('画布已切换');
    active = 'canvas-a';
    await expect(routeChatToolCall({ ...base, approved: true, context: { ...base.context, recentMessages: [] } })).rejects.toThrow('加载回执');
    const explicit = { ...base, context: { ...base.context, userText: '请在当前画布安装这个技能' } };
    await expect(routeChatToolCall({ ...explicit, workspacePermission: 'workspace' })).resolves.toMatchObject({ requiresApproval: true });
    await expect(routeChatToolCall(explicit)).resolves.toMatchObject({ requiresApproval: false, result: { installed: true, canvasId: active } });
    expect(getCanvasInstalledChatSkill('canvas-a')).toMatchObject({ id: skillId, instructions: 'Check original evidence.' });
    expect(getCanvasInstalledChatSkill('canvas-b')).toBeUndefined();
  });

  it('enables only bundled plugin versions on the confirmed canvas', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => values.set(k, v) });
    let active = 'canvas-a';
    const execute = createInspirationChatToolExecutor({ executeExistingTool: vi.fn(), getActiveCanvasId: () => active,
      createFile: vi.fn(), generateMedia: vi.fn(), searchWeb: vi.fn(), listWorkflowDescriptors: () => [] });
    const base = { name: 'canvas_enable_plugin', args: { pluginId: 'dsh-office' }, context: { ...context, canvasId: active },
      executor: execute, workspacePermission: 'full' as const, approvalMode: 'auto' as const };
    expect(await routeChatToolCall(base)).toMatchObject({ requiresApproval: true });
    active = 'canvas-b';
    await expect(routeChatToolCall({ ...base, approved: true })).rejects.toThrow('画布已切换');
    active = 'canvas-a';
    await expect(routeChatToolCall({ ...base, approved: true, args: { pluginId: 'not-in-package' } })).rejects.toThrow('没有随当前版本提供');
    const explicit = { ...base, context: { ...base.context, userText: '在画布启用这个插件' } };
    await expect(routeChatToolCall({ ...explicit, workspacePermission: 'workspace' })).resolves.toMatchObject({ requiresApproval: true });
    await expect(routeChatToolCall({ ...base, context: { ...base.context, userText: '不要启用这个插件' } })).rejects.toThrow('不执行');
    await expect(routeChatToolCall(explicit)).resolves.toMatchObject({ requiresApproval: false, result: { enabled: true, canvasId: active, version: '0.2.3-alpha.4' } });
    expect(isDshCanvasPluginEnabled('canvas-a', 'dsh-office')).toBe(true);
    expect(isDshCanvasPluginEnabled('canvas-b', 'dsh-office')).toBe(false);
  });
});
