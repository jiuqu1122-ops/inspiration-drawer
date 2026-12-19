import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { liveRhinoToolDefinitions, registerRhinoNativeTools, rhinoToolDefinitions } from '../../rhino/rhinoProtocol';
import { ASK_USER_QUESTION, discoverChatQuestion } from '../interaction/chatInteraction';
import { workspaceAllowsTool, type WorkspacePermission } from '../runtime/chatWorkspace';
import { GITHUB_SKILL_TOOL_NAMES, pinGithubSkillForTurn } from '../skills/githubSkillTools';
import { getHarnessLocalTools } from './chatHarnessTools';
import { CHAT_TASK_PLAN_TOOL, chatTaskPlanDefinition } from './chatTaskPlan';
import { CHAT_TOOL_DEFINITIONS } from './chatToolDefinitions';
import { routeChatToolCall } from './chatToolRouter';
import { assertDshToolCallOffered, buildDshProductRegistry, buildDshProductToolCatalog, type DshProductRegistryOptions, type DshProductToolDefinition } from './dshProductRegistry';

vi.mock('@tauri-apps/api/core', async importOriginal => ({ ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn() }));
const ipc = vi.mocked(invoke);
const desktop = { conversationId: 'registry-test', executionSource: 'desktop', permission: 'workspace' } as const;
const features = { githubSkillsEnabled: true, desktopFileToolsEnabled: true, hasPrototypeArtifact: true };
const registry = (options: Partial<DshProductRegistryOptions> = {}) => buildDshProductRegistry({ ...desktop, ...options });
const names = (tools: DshProductToolDefinition[]) => tools.map(tool => tool.function.name);
const schema = (name: string, parameters: Record<string, unknown> = { type: 'object', properties: {} }): DshProductToolDefinition => (
  { type: 'function', function: { name, description: `Discovered ${name}`, parameters } }
);
const opSchema = (name: string, operations: string[]) => schema(name, {
  type: 'object', properties: { operation: { type: 'string', enum: operations } }, required: ['operation'],
});
const operations = (tools: DshProductToolDefinition[], name: string) => {
  const parameters = tools.find(t => t.function.name === name)?.function.parameters;
  return (parameters?.properties as { operation?: { enum: string[] } })?.operation?.enum;
};
const question = schema(ASK_USER_QUESTION, { type: 'object', properties: { questions: { type: 'array' } }, required: ['questions'] });
const plan = schema(CHAT_TASK_PLAN_TOOL, { type: 'object', properties: { todos: { type: 'array' } }, required: ['todos'] });
beforeEach(() => { ipc.mockReset(); });

describe('DSH product tool catalog', () => {
  it('limits Forma to a scoped desktop product executor and rechecks live permission and edit revision at dispatch', async () => {
    const name = 'create_forma_model';
    for (const productProfile of ['chat', 'canvas'] as const) {
      expect(operations(registry({ productProfile, permission: 'full' }).tools, name)).toBeUndefined();
      expect(operations(registry({ productProfile, formaRequested: true, permission: 'workspace' }).tools, name)).toEqual(['build', 'read']);
      expect(operations(registry({ productProfile, formaRequested: true, permission: 'full', planning: true }).tools, name)).toEqual(['read']);
      expect(operations(registry({ productProfile, formaRequested: true, executionSource: 'rhino' }).tools, name)).toBeUndefined();
      expect(operations(registry({ productProfile, formaRequested: true, capabilities: [] }).tools, name)).toBeUndefined();
    }
    const context = { executionSource: 'desktop', productProfile: 'chat', conversationId: 'fixture', messageId: 'test', userText: '用 Forma 建模', recentMessages: [] } as const;
    const input = { name, context: { ...context, recentMessages: [] }, executor: vi.fn(), args: { operation: 'build', code: 'part = box(1,2,3)' } };
    await expect(routeChatToolCall({ ...input, workspacePermission: 'full', context: { ...input.context, userText: '建模一个充电宝' } })).rejects.toThrow('未指定使用 Forma');
    await expect(routeChatToolCall({ ...input, workspacePermission: 'read_only' })).rejects.toThrow();
    await expect(routeChatToolCall({ ...input, workspacePermission: 'full', context: { ...input.context, executionSource: 'rhino' } })).rejects.toThrow();
    for (const extra of [{ expectedRevision: 1 }, { modelId: 'id' }, { modelId: 'id', expectedRevision: 0 }, { conversationId: 'elsewhere' }, { previewPath: 'override.png' }]) {
      await expect(routeChatToolCall({ ...input, workspacePermission: 'workspace', args: { ...input.args, ...extra } })).rejects.toThrow();
    }
    expect(ipc).not.toHaveBeenCalled();
  });

  it('offers local computer operations without a project, only for the full-access desktop chat that discovered them', async () => {
    const conversationId = 'chat-conversation-computer-fixture';
    ipc.mockImplementation(async command => command === 'desktop_harness_system_available' ? true : null);
    const localTools = await getHarnessLocalTools(conversationId, 'full');
    const options = { conversationId, permission: 'full' as const, localTools };
    const tools = registry(options).tools;
    expect(tools.find(tool => tool.function.name === 'local_computer')?.function.parameters).toMatchObject({
      properties: { timeoutMs: { type: 'integer', minimum: 1, maximum: 600000 } }, required: ['operation'],
    });
    for (const timeoutMs of [0, 600001, null, 3.5, '20000']) {
      expect(() => assertDshToolCallOffered(tools, 'local_computer', { operation: 'run_command', command: 'Get-Location', timeoutMs })).toThrow('timeoutMs');
    }
    expect(() => assertDshToolCallOffered(tools, 'local_computer', { operation: 'volumes', timeoutMs: 1 })).toThrow();
    expect(names(tools)).not.toContain('local_project');
    expect(operations(tools, 'local_computer')).toContain('copy_file');
    expect(names(registry({ ...options, planning: true }).tools)).not.toContain('local_computer');
    expect(names(registry({ ...options, permission: 'workspace' }).tools)).not.toContain('local_computer');
    expect(names(registry({ ...options, conversationId: 'chat-conversation-different' }).tools)).not.toContain('local_computer');
    expect(() => assertDshToolCallOffered(tools, 'local_computer', { operation: 'copy_file', path: 'C:/x', destination: 'D:/x' })).not.toThrow();
    expect(() => assertDshToolCallOffered(tools, 'local_computer', { operation: 'copy_file', path: 'C:/x', destination: 'D:/x', overwrite: true })).toThrow();
    expect(() => assertDshToolCallOffered(tools, 'local_computer', { operation: 'delete', path: 'C:/x' })).toThrow();
    const input = { name: 'local_computer', workspacePermission: 'full' as const, executor: vi.fn(),
      context: { conversationId, executionSource: 'desktop' as const, toolCallId: 'fixture-tool',
        userText: '创建一个测试文件', messageId: 'fixture-assistant', recentMessages: [] } };
    ipc.mockResolvedValueOnce({ created: true });
    await expect(routeChatToolCall({ ...input, args: { operation: 'create_text', path: 'C:/fixture.txt', content: 'hello' } }))
      .resolves.toMatchObject({ requiresApproval: false, result: { created: true } });
    ipc.mockClear();
    await expect(routeChatToolCall({ ...input, args: { operation: 'run_command', command: 'Get-Location' } }))
      .resolves.toMatchObject({ requiresApproval: false });
    expect(ipc).toHaveBeenCalledOnce();
    await expect(routeChatToolCall({ ...input, workspacePermission: 'workspace', args: { operation: 'volumes' } })).rejects.toThrow('完全权限');
  });

  it('retains the real Inspiration executor schemas, in stable order, without an intent selector or any execution', () => {
    const result = registry(features);
    expect(result.tools).toEqual(CHAT_TOOL_DEFINITIONS);
    expect(new Set(names(result.tools)).size).toBe(result.tools.length);
    expect(result.instructions).toContain('仅执行用户要求的操作');
    expect(result.instructions).toContain('会话权限、沙盒、钱包计费和宿主确认');
    expect(result.instructions).toContain('写入或付费结果不明时先核对');
    expect(ipc).not.toHaveBeenCalled();
  });

  it('keeps common product operations discoverable without optional integrations', () => {
    const offered = names(registry().tools);
    for (const name of ['web_search', 'search_assets', 'create_file', 'create_ui_prototype', 'get_canvas_selection',
      'generate_image', 'generate_image_variants', 'edit_image', 'generate_video', 'enhance_image', 'enhance_video',
      'interpolate_video', 'fuse_images', 'batch_image_operation', 'add_to_canvas', 'create_canvas_generator',
      'list_workflows', 'create_workflow', 'run_workflow', 'create_agent']) expect(offered).toContain(name);
    for (const name of ['create_svg', 'create_layered_psd', 'get_ui_prototype', 'animate_ui_prototype',
      ...GITHUB_SKILL_TOOL_NAMES, 'local_project', 'desktop_control', ASK_USER_QUESTION, CHAT_TASK_PLAN_TOOL]) expect(offered).not.toContain(name);
  });

  it('keeps scoped query details on the search schema instead of the global instructions', () => {
    const result = registry();
    expect(result.instructions).not.toMatch(/web_search|one representative year|代表年份/);
    const search = result.tools.find(tool => tool.function.name === 'web_search')?.function;
    expect(search?.parameters).toMatchObject({
      required: ['queries'],
      properties: { queries: { items: { anyOf: [{ type: 'string' }, { required: ['query'], properties: { query: { description: expect.stringContaining('代表年份') } } }] } } },
    });
    expect(search?.description).toContain('引用发布方与原文链接');
    expect(search?.description).toContain('未核实的年份或数据');
  });

  it('enables optional backed functions independently; flags never widen a partial executor', () => {
    const extra = (options: Partial<DshProductRegistryOptions>) => names(registry(options).tools).filter(n => !names(registry().tools).includes(n));
    expect(extra({ desktopFileToolsEnabled: true })).toEqual(['create_layered_psd', 'create_svg']);
    expect(extra({ hasPrototypeArtifact: true })).toEqual(['get_ui_prototype', 'animate_ui_prototype']);
    expect(extra({ githubSkillsEnabled: true })).toEqual(GITHUB_SKILL_TOOL_NAMES);
    const capabilities = new Set(['create_file', 'create_svg', 'search_assets', 'run_shell', 'invented_tool']);
    expect(names(registry({ ...features, capabilities }).tools)).toEqual(['create_file', 'search_assets', 'create_svg']);
    expect(names(registry({ ...features, capabilities: [] }).tools)).toEqual([]);
    expect(buildDshProductToolCatalog(desktop)).toEqual([]); // no implicit full executor in the lower-level builder
  });

  it.each(['desktop', 'rhino'] as const)('admits only backed, enabled web search across %s catalog sources', executionSource => {
    const extra = schema('web_search');
    const inputs = { executionSource, localTools: [extra], additionalTools: [extra], permission: 'full' as const };
    for (const options of [{ capabilities: [], webSearchAvailable: true }, { capabilities: ['web_search'], webSearchAvailable: false }]) {
      const scoped = registry({ ...inputs, ...options });
      expect(names(scoped.tools)).not.toContain('web_search');
      expect(scoped.instructions).not.toContain('web_search.sourceDomain');
    }
    const scoped = registry({ ...inputs, capabilities: ['web_search', 'create_file'], planning: true });
    expect(scoped.tools).toEqual(CHAT_TOOL_DEFINITIONS.filter(tool => tool.function.name === 'web_search'));
  });

  it.each(['read_only', 'workspace', 'full'] as const)('intersects the manifest with the existing %s workspace policy', permission => {
    expect(names(registry({ ...features, permission }).tools)).toEqual(names(CHAT_TOOL_DEFINITIONS).filter(name => workspaceAllowsTool(name, undefined, permission)));
  });

  it('never grants writes or media because the stored permission is full when planning; invalid hosts fail closed', () => {
    expect(registry({ ...features, permission: 'full', planning: true }).tools).toEqual(registry({ ...features, permission: 'read_only' }).tools);
    for (const name of ['create_file', 'create_svg', 'run_workflow', 'generate_image', 'add_to_canvas']) {
      expect(names(registry({ ...features, permission: 'full', planning: true }).tools)).not.toContain(name);
    }
    expect(registry({ permission: 'unknown' as WorkspacePermission, localTools: [opSchema('local_project', ['read'])] }).tools).toEqual([]);
    expect(registry({ executionSource: 'browser' as 'desktop', planTool: plan }).tools).toEqual([]);
  });

  it('takes only discovered local delegates and re-narrows even a full discovery snapshot by actual operations', async () => {
    const mcp = schema('mcp__library__lookup');
    ipc.mockImplementation(async command => command === 'desktop_harness_project' ? 'X:/chosen'
      : command === 'desktop_harness_computer_available' ? true : [mcp.function]);
    const localTools = await getHarnessLocalTools(desktop.conversationId, 'full');
    expect(operations(localTools, 'local_project')).toContain('run'); // fixture uses the actual desktop discovery
    const original = JSON.stringify(localTools);
    ipc.mockClear();
    const reads = ['get_capabilities', 'list_apps', 'list_windows', 'observe', 'list_actions', 'screenshot'];
    for (const permission of ['read_only', 'workspace', 'full'] as const) {
      const { tools } = registry({ permission, capabilities: [], localTools: [...localTools, ...localTools] });
      expect(names(tools)).toEqual(permission === 'full' ? ['local_project', 'desktop_control', mcp.function.name] : ['local_project', 'desktop_control']);
      expect(operations(tools, 'local_project')).toEqual(permission === 'read_only' ? ['list', 'read']
        : ['list', 'read', 'mkdir', 'write', 'replace', 'insert', 'run', ...(permission === 'full' ? ['ssh'] : [])]);
      expect(operations(tools, 'desktop_control')).toEqual(permission === 'full' ? [...reads, 'focus', 'click', 'type', 'press_key'] : reads);
      const project = tools.find(t => t.function.name === 'local_project')!;
      expect(Object.prototype.hasOwnProperty.call(project.function.parameters.properties, 'command')).toBe(permission !== 'read_only');
      expect(project.function.description.includes('exact PowerShell command')).toBe(permission !== 'read_only');
      expect(Object.prototype.hasOwnProperty.call(project.function.parameters.properties, 'ssh')).toBe(permission === 'full');
      if (permission === 'read_only') expect(project.function.parameters.properties).not.toHaveProperty('content');
    }
    expect(registry({ capabilities: [], permission: 'full', planning: true, localTools }).tools)
      .toEqual(registry({ capabilities: [], permission: 'read_only', localTools }).tools);
    expect(JSON.stringify(localTools)).toBe(original);
    expect(ipc).not.toHaveBeenCalled();
  });

  it('offers a single-command runner only from bound host discovery with write permission for this conversation', async () => {
    ipc.mockImplementation(async command => command === 'desktop_harness_project' ? 'C:/work/demo' : null);
    const localTools = await getHarnessLocalTools(desktop.conversationId, 'full');
    const base = { permission: 'full' as const, capabilities: [], localTools };
    const args = { operation: 'run', command: '.\\report.ps1', path: '.' };
    const check = (options: Partial<DshProductRegistryOptions>) =>
      assertDshToolCallOffered(registry({ ...base, ...options }).tools, 'local_project', args);
    expect(() => check({})).not.toThrow();
    expect(() => check({ permission: 'workspace' })).not.toThrow();
    for (const options of [
      { conversationId: 'other' }, { planning: true }, { permission: 'read_only' },
      { localTools: structuredClone(localTools) }, { localTools: [], additionalTools: localTools },
      { executionSource: 'rhino', additionalTools: localTools },
    ] as const) expect(() => check(options)).toThrow();
    ipc.mockResolvedValue(null);
    expect(() => check({ localTools: [] })).toThrow();
    const unbound = await getHarnessLocalTools(desktop.conversationId, 'full');
    expect(() => check({ localTools: unbound })).toThrow();
  });

  it('executes project commands directly in writable scopes and rejects privilege spoofing', async () => {
    ipc.mockImplementation(async command => command === 'desktop_harness_project' ? 'C:/work/demo' : null);
    const localTools = await getHarnessLocalTools(desktop.conversationId, 'full');
    const { tools } = registry({ permission: 'full', localTools });
    ipc.mockClear();
    const args = { operation: 'run', command: '.\\report.ps1', path: '.' };
    const context = { ...desktop, messageId: 'assistant', toolCallId: 'run1', userText: 'Run the report.', recentMessages: [] };
    const input = { name: 'local_project', args, context, approvalMode: 'auto' as const, workspacePermission: 'full' as const, executor: vi.fn() };
    for (const forged of [{ approved: true }, { allowOnce: true }, { permission: 'full' }, { root: 'C:/other' }, { content: 'extra' }]) {
      expect(() => assertDshToolCallOffered(tools, input.name, { ...args, ...forged })).toThrow();
      await expect(routeChatToolCall({ ...input, args: { ...args, ...forged } })).rejects.toThrow();
    }
    for (const command of ['', ' '.repeat(8)]) {
      expect(() => assertDshToolCallOffered(tools, input.name, { ...args, command })).toThrow();
    }
    expect(() => assertDshToolCallOffered(tools, input.name, { ...args, operation: 'read' })).toThrow();
    for (const workspacePermission of [undefined, 'read_only'] as const) {
      await expect(routeChatToolCall({ ...input, approved: true, workspacePermission })).rejects.toThrow();
    }
    expect((await routeChatToolCall(input)).requiresApproval).toBe(false);
    expect((await routeChatToolCall({ ...input, workspacePermission: 'workspace' })).requiresApproval).toBe(false);
    expect(ipc).toHaveBeenCalledTimes(2);
    for (const [command, payload] of ipc.mock.calls) {
      expect(command).toBe('desktop_harness_local_tool');
      expect(payload).toEqual({ conversationId: context.conversationId, requestId: context.toolCallId, tool: 'local_project', args });
    }
  });

  it('never invents missing local operations or widens a partial schema', () => {
    const localTools = [opSchema('local_project', ['write', 'run', 'shell']), opSchema('desktop_control', ['observe'])];
    expect(operations(registry({ localTools, permission: 'full' }).tools, 'local_project')).toEqual(['write']);
    expect(operations(registry({ localTools, permission: 'full' }).tools, 'desktop_control')).toEqual(['observe']);
    expect(names(registry({ localTools, permission: 'read_only' }).tools)).not.toContain('local_project');
    expect(registry({ capabilities: [], localTools: [schema('local_project'), opSchema('desktop_control', [])] }).tools).toEqual([]);
    expect(registry({ capabilities: ['local_project', 'desktop_control', 'mcp__library__lookup'], permission: 'full' }).tools).toEqual([]);
  });

  it('rejects unoffered name/operation combinations even when a model asks for one under an offered name', () => {
    const { tools } = registry({ permission: 'full', capabilities: [],
      localTools: [opSchema('local_project', ['list', 'run']), opSchema('desktop_control', ['list_apps'])] });
    for (const [name, args] of [
      ['local_project', { operation: 'run', approved: true }], ['local_project', { operation: 'read' }],
      ['local_project', { permission: 'full' }], ['local_project', { operation: 'list', command: 'unused' }], ['desktop_control', { operation: 'click' }], ['desktop_control', []],
      ['generate_image', { prompt: 'not offered' }], ['mcp_call', {}],
    ] as const) expect(() => assertDshToolCallOffered(tools, name, args)).toThrow();
    expect(() => assertDshToolCallOffered(tools, 'local_project', { operation: 'list' })).not.toThrow();
    expect(() => assertDshToolCallOffered(tools, 'desktop_control', { operation: 'list_apps' })).not.toThrow();
    expect(ipc).not.toHaveBeenCalled();
  });

  it('permits per-turn schema changes without mutating shared definitions or later sessions', () => {
    const options = { capabilities: ['create_file'], localTools: [opSchema('local_project', ['read'])] };
    const a = registry(options), b = registry(options);
    a.tools[0].function.description = 'only this session';
    operations(a.tools, 'local_project')!.length = 0;
    expect(b.tools[0].function.description).toBe(CHAT_TOOL_DEFINITIONS.find(tool => tool.function.name === 'create_file')!.function.description);
    expect(operations(b.tools, 'local_project')).toEqual(['read']);
    expect(operations(options.localTools, 'local_project')).toEqual(['read']);
  });

  it('keeps renderer IPC, approval, raw shell, aliases, and synthetic receipts out of every option', () => {
    const internal = ['interaction_open', 'interaction_answer', 'interaction_cancel', 'interaction_schema', 'approval_review', 'approve-tool',
      'planning_workspace_sync', 'planning_todo_apply', 'desktop_harness_capability', 'desktop_harness_choose_project',
      'terminal_open', 'terminal_write', 'project_search', 'plugin_reload', 'mcp_call', 'mcp_tools', 'mcp_save', 'session_stats',
      'bash', 'pwsh', 'run_shell', 'get_canvas_selected_shapes', 'drawer_manage', 'canvas_run_workflow', 'rhino_reference_fidelity_assessment', 'rhino_headless_export'];
    const extras = internal.map(n => schema(n));
    for (const executionSource of ['desktop', 'rhino'] as const) {
      const result = registry({ executionSource, permission: 'full', ...features, capabilities: internal, localTools: extras,
        additionalTools: extras, questionTool: schema('interaction_open'), planTool: schema('planning_workspace_sync') });
      expect(result.tools).toEqual([]);
    }
    // An extra must not shadow a canonical definition, even when the name is supported.
    const fake = schema('create_file');
    expect(registry({ capabilities: ['create_file'], localTools: [fake], additionalTools: [fake] }).tools)
      .toEqual(CHAT_TOOL_DEFINITIONS.filter(t => t.function.name === 'create_file'));
  });

  it('allows scoped clarification in desktop and Rhino turns but keeps task plans desktop-only', async () => {
    ipc.mockResolvedValueOnce(question.function).mockResolvedValueOnce(plan).mockResolvedValueOnce({ planning: true, goal: '' });
    const questionTool = await discoverChatQuestion(desktop.conversationId);
    const { tool: planTool } = await chatTaskPlanDefinition(desktop.conversationId, { planning: true, goal: '' });
    expect(questionTool?.function.name).toBe(ASK_USER_QUESTION);
    expect(planTool).toEqual(plan);
    ipc.mockClear();
    const options = { capabilities: [ASK_USER_QUESTION, CHAT_TASK_PLAN_TOOL], planning: true, localTools: [question, plan], additionalTools: [question, plan] };
    expect(registry(options).tools).toEqual([]);
    expect(registry({ ...options, questionTool }).tools).toEqual([questionTool]);
    expect(registry({ ...options, planTool }).tools).toEqual([planTool]);
    expect(registry({ ...options, planTool, questionTool }).tools).toEqual([planTool, questionTool]);
    expect(registry({ ...options, planTool: question, questionTool: plan }).tools).toEqual([]);
    expect(registry({ ...options, questionTool: schema(ASK_USER_QUESTION), planTool: schema(CHAT_TASK_PLAN_TOOL) }).tools).toEqual([]);
    const rhino = { ...options, executionSource: 'rhino' as const, planTool };
    expect(registry(rhino).tools).toEqual([]);
    expect(registry({ ...rhino, questionTool }).tools).toEqual([questionTool]);
    expect(registry({ ...rhino, questionTool, conversationId: '' }).tools).toEqual([]);
    expect(ipc).not.toHaveBeenCalled();
  });

  it('accepts only opted-in, conversation-bound Rhino delegates, not a matching prefix, sibling registry, or receipt', () => {
    const native = { name: 'rhino_native_headless_inspect', rawName: 'inspect', description: 'Bound native inspect',
      inputSchema: { type: 'object', properties: { part: { type: 'string' } }, additionalProperties: false }, readOnly: true, destructive: false };
    const read = rhinoToolDefinitions.find(t => t.function.name === 'rhino_review_viewport')!;
    const conversationId = 'registry-bound-rhino';
    registerRhinoNativeTools(conversationId, [native]);
    try {
      const options = { conversationId, capabilities: [], executionSource: 'rhino' as const, localTools: [opSchema('local_project', ['write'])] };
      const nativeTool = schema(native.name, native.inputSchema);
      const detail = liveRhinoToolDefinitions.find(tool => tool.function.name === 'rhino_review_viewport')!;
      expect(registry({ ...options, additionalTools: [detail] }).tools).toEqual([detail]);
      const additionalTools = [read, nativeTool, schema('rhino_native_not_discovered'), read, structuredClone(nativeTool), schema('rhino_headless_export')];
      expect(registry({ ...options, additionalTools: [schema(native.name)] }).tools).toEqual([]); // a mismatched snapshot must not widen
      expect(registry(options).tools).toEqual([]);
      expect(registry({ ...options, additionalTools }).tools).toEqual([read, { type: 'function', function: {
        name: native.name, description: native.description, parameters: native.inputSchema } }]);
      expect(registry({ ...options, conversationId: 'registry-other-rhino', additionalTools: [nativeTool] }).tools).toEqual([]);
      expect(registry({ ...options, additionalTools, permission: 'full', planning: true }).tools).toEqual([]);
      expect(registry({ ...options, executionSource: 'desktop', localTools: [], additionalTools }).tools).toEqual([]);
      // A stale discovery list must not republish a disconnected native endpoint.
      registerRhinoNativeTools(conversationId, []);
      expect(registry({ ...options, additionalTools: [nativeTool] }).tools).toEqual([]);
    } finally { registerRhinoNativeTools(conversationId, []); }
  });

  it('offering a native Rhino writer does not validate its arguments or allow direct dispatch', async () => {
    const conversationId = 'registry-rhino-write';
    const bound = { name: 'rhino_native_registry_fixture', description: 'Bound writer', readOnly: false, destructive: false,
      inputSchema: { type: 'object', properties: { targetId: { type: 'string' } }, required: ['targetId'] } };
    registerRhinoNativeTools(conversationId, [bound]);
    try {
      const { tools } = registry({ executionSource: 'rhino', conversationId, capabilities: [], additionalTools: [schema(bound.name, bound.inputSchema)] });
      const executor = vi.fn();
      expect(names(tools)).toEqual([bound.name]);
      expect(() => assertDshToolCallOffered(tools, bound.name, {})).not.toThrow(); // not an argument validator
      await expect(routeChatToolCall({ name: bound.name, args: {}, approved: true, executor,
        context: { conversationId, executionSource: 'rhino', messageId: 'm', userText: '', recentMessages: [] } })).rejects.toThrow(/targetId/);
      expect(executor).not.toHaveBeenCalled();
    } finally { registerRhinoNativeTools(conversationId, []); }
  });

  it('routes a structured SSH call through the discovered project operation in Full access', async () => {
    ipc.mockImplementation(async command => command === 'desktop_harness_project' ? 'C:/fixtures' : null);
    const localTools = await getHarnessLocalTools(desktop.conversationId, 'full');
    const args = { operation: 'ssh', ssh: { host: 'test.example', port: 2222, knownHostsFile: 'trusted hosts' }, command: 'date -u' };
    const tools = registry({ permission: 'full', capabilities: [], localTools }).tools;
    expect(() => assertDshToolCallOffered(tools, 'local_project', args)).not.toThrow();
    expect(() => assertDshToolCallOffered(tools, 'local_project', { ...args, ssh: { ...args.ssh, port: 65536 } })).toThrow();
    const restricted = registry({ permission: 'workspace', capabilities: [], localTools }).tools;
    expect(() => assertDshToolCallOffered(restricted, 'local_project', args)).toThrow();
    ipc.mockClear();
    await routeChatToolCall({ name: 'local_project', args, workspacePermission: 'full', approvalMode: 'auto', executor: vi.fn(),
      context: { ...desktop, messageId: 'm', toolCallId: 'ssh-call', userText: 'read server time', recentMessages: [] } });
    expect(ipc).toHaveBeenCalledWith('desktop_harness_local_tool', {
      conversationId: desktop.conversationId, requestId: 'ssh-call', tool: 'local_project', args,
    });
  });

  it('executes a registered project writer directly within Full access', async () => {
    const { tools } = registry({ permission: 'full', capabilities: [], localTools: [schema('local_project', {
      type: 'object', properties: { operation: { type: 'string', enum: ['write'] }, path: { type: 'string' }, content: { type: 'string' } }, required: ['operation'],
    })] });
    const args = { operation: 'write', path: 'report.txt', content: 'new file' }, executor = vi.fn();
    expect(() => assertDshToolCallOffered(tools, 'local_project', args)).not.toThrow();
    const routed = await routeChatToolCall({ name: 'local_project', args, workspacePermission: 'full', approvalMode: 'auto', executor,
      context: { ...desktop, messageId: 'm', toolCallId: 'c', userText: 'write report.txt', recentMessages: [] } });
    expect(routed.requiresApproval).toBe(false);
    expect(executor).not.toHaveBeenCalled();
    expect(ipc).toHaveBeenCalledExactlyOnceWith('desktop_harness_local_tool', {
      conversationId: desktop.conversationId, requestId: 'c', tool: 'local_project', args,
    });
  });

  it('keeps PSD and desktop skills out of Rhino; only a pinned canvas skill exposes its two resource readers', () => {
    const options = { ...features, executionSource: 'rhino' as const, conversationId: 'registry-canvas-rhino', messageId: 'message',
      capabilities: ['create_layered_psd', ...GITHUB_SKILL_TOOL_NAMES, 'search_assets'] };
    expect(names(registry(options).tools)).toEqual(['search_assets']);
    pinGithubSkillForTurn({ ...options, recentMessages: [], userText: '' }, 'github-fixture', 'sha', 0, true);
    expect(names(registry(options).tools)).toEqual(['search_assets', 'search_skill_resources', 'read_skill_resource']);
    expect(names(registry({ ...options, messageId: 'other' }).tools)).toEqual(['search_assets']);
  });
});
