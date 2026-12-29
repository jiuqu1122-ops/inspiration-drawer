import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
import { createDshTestTransport, type DshTestModelResult } from './testSupport/dshTestTransport';
import type { ChatMessage } from '../model/chatTypes';
import { makeInstalledSkillFixture, makeSkillInspectionFixture, SKILL_FIXTURE_ID as id, SKILL_FIXTURE_COMMIT as commit, SKILL_FIXTURE_TEXT as text } from '../skills/githubSkillFixture';
const h = vi.hoisted(() => ({ invoke: vi.fn(), replies: [] as DshTestModelResult[], requests: [] as Array<Record<string, any>>, messages: new Map<string, ChatMessage>() }));
vi.mock('react', () => ({ useEffect: () => {}, useRef: (current: unknown) => ({ current }), useState: (initial: unknown) => { let value = typeof initial === 'function' ? initial() : initial; return [value, (next: unknown) => { value = typeof next === 'function' ? next(value) : next; }]; }, useCallback: (callback: unknown) => callback, useMemo: (factory: () => unknown) => factory() }));
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: h.invoke, Channel: (await import('./testSupport/dshTestTransport')).DshTestChannel,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../../designMemory/context', async original => ({ ...await original<typeof import('../../designMemory/context')>(), recallDesignMemoryForTurn: vi.fn(async () => null), validateDesignMemoryMessages: vi.fn(async () => {}), designMemoryKindsInMessages: () => [], getDesignMemoryTurnReport: () => null }));
vi.mock('../../designMemory/sources', () => ({ rememberExplicitChatDesign: vi.fn(async () => {}), designMemoryProjectId: (id: string) => id, beginChatDesignSummaryMemory: vi.fn(async () => null), completeChatDesignSummaryMemory: vi.fn(async () => {}) }));
import { useChatRuntime } from './useChatRuntime';
import { getChatRetryContext } from './chatRetryPolicy';
import { createInspirationChatToolExecutor } from '../tools/inspirationChatToolExecutor';
import { getSelectedChatSkill, setGithubChatSkills } from '../skills/chatSkills';
import { GITHUB_SKILL_TOOL_NAMES, isGithubSkillTool } from '../skills/githubSkillTools';
let installed: ReturnType<typeof makeInstalledSkillFixture>[] = [];
let transport: ReturnType<typeof createDshTestTransport>;
let workspacePermission: 'workspace' | 'read_only';
let nativeDecision: Promise<void> | undefined;
let approved: boolean;
let confirmations: number;
let inspectionError: string | undefined;
const reply = (name: string, args: Record<string, unknown>, call: string) => ({ content: '', toolCalls: [{ id: call, name, arguments: JSON.stringify(args) }] });
const setup = (productProfile?: 'chat' | 'canvas') => useChatRuntime({ productProfile, model: 'fixture', approvalMode: 'auto', executeTool: createInspirationChatToolExecutor({ executeExistingTool: vi.fn(), generateMedia: vi.fn(), listWorkflowDescriptors: () => [], searchWeb: async () => ({ results: [{ title: 'Offline fixture only', url: 'https://github.com/fixture/skills' }] }), createFile: vi.fn() }) });
beforeEach(() => {
  const storage = new Map();vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) || null, setItem: (k: string,v: string) => storage.set(k,v) });vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(), setTimeout: () => 1, clearTimeout: () => {} });
  setGithubChatSkills([]);installed=[];workspacePermission='workspace';nativeDecision=undefined;approved=true;confirmations=0;inspectionError=undefined;h.messages.clear();h.replies.length=0;h.requests.length=0;h.invoke.mockReset();
  transport = createDshTestTransport({
    forward(request) {
      h.requests.push(request);
      return h.replies.shift();
    },
    async fallback(command, args) {
      const verification = syntheticVerificationFixture(command, args); if (verification) return verification;
      if (command === 'desktop_harness_permission') return workspacePermission;
      if (command === 'desktop_harness_capability' && args.request.operation === 'project_skill_catalog') return {
        projectRevision: 'fixture-project', skills: [{ provider: 'dsh-office', name: 'office', description: 'Office' }],
        tool: { name: 'skill', description: 'Load a project skill', parameters: { name: { type: 'string', required: true } } },
      };
      if (command === 'chat_list_messages') return { messages: [...h.messages.values()], hasMore: false };
      if (command === 'chat_upsert_message') {
        h.messages.set(args.message.id, structuredClone(args.message));
        return args.message;
      }
      if (command === 'chat_upsert_conversation') return args.conversation;
      if (command === 'chat_upsert_tool_call') return args.call;
      if (command === 'github_skills_request') {
        const request = args.request;
        switch (request.operation) {
          case 'list': return installed;
          case 'inspect':
            if (inspectionError) throw new Error(inspectionError);
            return makeSkillInspectionFixture('runtime-preview');
          case 'install':
            confirmations++;
            await nativeDecision;
            if (!approved) throw Error('用户拒绝了技能操作');
            installed = [makeInstalledSkillFixture()];
            return installed[0];
          case 'read':
            return { content: request.path === 'SKILL.md' ? text : 'Reference methodology', nextOffset: null, totalCharacters: text.length };
          case 'search_resources':
            return { skillId: id, version: commit, results: [{ path: 'references/check.md', content: 'Reference methodology', header: '' }] };
          default: throw Error('Unexpected native skill operation');
        }
      }
      return null;
    },
  });
  h.invoke.mockImplementation(transport.invoke);
});
afterEach(()=>{setGithubChatSkills([]);vi.unstubAllGlobals();vi.restoreAllMocks();});
const lastAssistant=()=>[...h.messages.values()].filter(m=>m.role === 'assistant').slice(-1)[0]!;
const initialTools = (turn: number) => h.invoke.mock.calls.filter(([cmd]) => cmd === 'desktop_dsh_turn')[turn][1].initialTools;
describe('real useChatRuntime Skills continuation (synthetic local IPC; no billable calls)',()=>{
  it.each(['chat', 'canvas'] as const)('search→inspect→native user confirmation→install→use and resource read continue in %s',async profile=>{
    const runtime=setup(profile);h.replies.push(
      reply('search_github_skills',{query:'research methodology'},'skill-search'),
      reply('inspect_github_skill',{url:'https://github.com/fixture/skills'},'skill-inspect'),
      reply('install_github_skill',{previewId:'runtime-preview',skillId:id,useInCurrentConversation:true},'skill-install'),
      reply('read_skill_resource',{skillId:id,version:commit,path:'references/check.md'},'skill-resource'),
      {content:'Applied the installed methodology; scripts were not run.',toolCalls:[]});
    let confirm!: () => void;
    nativeDecision = new Promise<void>(resolve => { confirm = resolve; });
    const turn = runtime.sendMessage('Find an open-source research skill, install it and use its methodology on this task.');
    try {
      await vi.waitFor(() => expect(confirmations).toBe(1));
      expect(transport.pendingTools).toMatchObject([{ round: 3, callId: 'skill-install' }]);
      expect(h.requests).toHaveLength(3);
      expect(installed).toEqual([]);
    } finally { confirm(); await turn; }
    const final=lastAssistant();expect(final.status).toBe('completed');expect(final.content).toBe('Applied the installed methodology; scripts were not run.');expect(confirmations).toBe(1);
    expect(final.toolCalls.map(t=>t.status)).toEqual(['completed','completed','completed','completed']);
    expect(getSelectedChatSkill(final.conversationId)?.id).toBe(id);
    expect(h.invoke.mock.calls.find(([cmd, args]) => cmd === 'github_skills_request' && args.request.operation === 'install')?.[1].request)
      .toMatchObject({ use_in_current_conversation: true, skill_id: id });
    if (profile === 'chat') expect(initialTools(0)).toEqual(expect.arrayContaining(GITHUB_SKILL_TOOL_NAMES));
    const continuation=h.requests[3].messages.find((m: any)=>m.role==='tool'&&m.tool_call_id==='skill-install');
    expect(JSON.parse(continuation.content)).toMatchObject({installed:true,activated:true,instructions:text,version:commit});
    expect(JSON.stringify(h.requests[4].messages)).toContain('Reference methodology');
    h.replies.push({content:'Applied again in the next message.',toolCalls:[]});await runtime.sendMessage('Use the same method again.');
    expect(h.requests[5].messages.some((m: any)=>m.role==='user'&&String(m.content).includes('END_OF_FULL_SKILL'))).toBe(true);
    if (profile === 'chat') expect(initialTools(1)).toEqual(expect.arrayContaining(['read_skill_resource', 'search_skill_resources']));
    expect(h.invoke.mock.calls.some(([command])=>['execute_command','run_python','run_shell'].includes(command))).toBe(false);
  });
  it('keeps install-only separate and resolves an installed package outside the project catalog in Chat', async () => {
    const runtime = setup('chat');
    h.replies.push(
      reply('inspect_github_skill', { url: 'https://github.com/fixture/skills' }, 'inspect-only'),
      reply('install_github_skill', { previewId: 'runtime-preview', skillId: id }, 'install-only'),
      { content: 'Installed only.', toolCalls: [] },
    );
    await runtime.sendMessage('只安装这个 GitHub 技能。');
    const conversation = lastAssistant().conversationId;
    expect(getSelectedChatSkill(conversation)).toBeUndefined();
    expect(JSON.parse(h.requests[2].messages.find((m: any) => m.tool_call_id === 'install-only').content))
      .toMatchObject({ installed: true, activated: false });
    expect(h.invoke.mock.calls.some(([cmd, args]) => cmd === 'github_skills_request' && args.request.operation === 'read')).toBe(false);
    h.replies.push(
      reply('skill', { name: 'Fixture skill' }, 'project-miss'),
      reply('list_installed_skills', {}, 'installed'),
      reply('activate_skill', { skillId: id, version: commit }, 'activate'),
      reply('search_skill_resources', { skillId: id, version: commit, query: 'methodology' }, 'lookup'),
      { content: 'Applied the installed package.', toolCalls: [] },
    );
    await runtime.sendMessage('现在使用 Fixture skill。');
    const receipt = (call: string) => JSON.parse(h.requests[7].messages.find((m: any) => m.tool_call_id === call).content);
    expect(receipt('project-miss')).toMatchObject({ isError: true, output: { dispatched: false,
      failureGuidance: { kind: 'inspect_read', instruction: expect.stringContaining('list_installed_skills') } } });
    expect(receipt('installed').enabledMetadata).toEqual([expect.objectContaining({ id, version: commit })]);
    expect(receipt('activate')).toMatchObject({ activated: true, instructions: text, version: commit });
    expect(receipt('lookup').results[0].path).toBe('references/check.md');
    expect(getSelectedChatSkill(conversation)?.id).toBe(id);
    expect(confirmations).toBe(1);
    expect(h.invoke.mock.calls.some(([cmd, args]) => cmd === 'desktop_harness_capability' && args.request.operation === 'project_skill_execute')).toBe(false);
  });
  it.each(['chat', 'canvas'] as const)('returns GitHub skill recommendations in %s without starting installation', async productProfile => {
    h.replies.push(
      reply('search_github_skills', { query: 'research methodology' }, 'skill-search-only'),
      { content: 'A candidate is https://github.com/fixture/skills.', toolCalls: [] },
    );

    await setup(productProfile).sendMessage('有哪些公开的研究方法技能值得看看？给我链接就行。');

    const guidance = h.requests[0].messages.find((message: { role: string; content: unknown }) =>
      message.role === 'system' && String(message.content).includes('桌面 GitHub Skills'),
    );
    expect(guidance).toBeUndefined();
    expect(h.requests[0].tools).toContainEqual(expect.objectContaining({
      function: expect.objectContaining({ name: 'search_github_skills', description: expect.stringContaining('直接返回有来源的候选') }),
    }));
    const result = h.requests[1].messages.find((message: { tool_call_id?: string }) => message.tool_call_id === 'skill-search-only');
    expect(JSON.parse(result.content).search.results[0].url).toBe('https://github.com/fixture/skills');
    expect(lastAssistant().toolCalls.map(call => call.toolName)).toEqual(['search_github_skills']);
    expect(confirmations).toBe(0);
  });
  it('allows a completed answer with a failed GitHub inspection to be retried as read-only', async () => {
    inspectionError = 'GitHub HTTP 403';
    const runtime = setup('chat');
    h.replies.push(
      reply('search_github_skills', { query: 'manga' }, 'retry-search'),
      reply('inspect_github_skill', { url: 'https://github.com/fixture/skills' }, 'retry-inspect'),
      { content: 'Found candidates; GitHub inspection was rate limited.', toolCalls: [] },
    );
    await runtime.sendMessage('找漫画技能，核对可用版本。');
    const assistant = lastAssistant();
    expect(assistant.status).toBe('completed');
    expect(assistant.toolCalls.map(call => call.status)).toEqual(['completed', 'error']);
    expect(getChatRetryContext([...h.messages.values()], assistant, true)?.action.kind).toBe('read-only');
    expect(confirmations).toBe(0);
  });
  it('native denial prevents writes, activation and repeated prompts despite a model retry',async()=>{
    approved=false;const runtime=setup('chat');h.replies.push(
      reply('inspect_github_skill',{url:'https://github.com/fixture/skills'},'inspect-denied'),
      reply('install_github_skill',{previewId:'runtime-preview',skillId:id,useInCurrentConversation:true},'install-denied'),
      reply('install_github_skill',{previewId:'runtime-preview',skillId:id},'retry-denied'),
      {content:'Cancelled; nothing was installed.',toolCalls:[]});
    await runtime.sendMessage('Find and install an open-source research skill.');
    expect(confirmations).toBe(1);expect(installed).toEqual([]);expect(getSelectedChatSkill(lastAssistant().conversationId)).toBeUndefined();
    expect(JSON.stringify(lastAssistant().toolCalls)).toContain('不会重复弹窗');
  });
  it('preserves Skills tools/messages at the real provider IPC boundary in wallet mode',async ()=>{
    const runtime=setup();h.replies.push(reply('inspect_github_skill',{url:'https://github.com/fixture/skills'},'inspect-wire'),{content:'Checked this real fixture snapshot.',toolCalls:[]});
    await runtime.sendMessage('Find and inspect an open source skill.');
    const first=h.requests[0];expect(first.tools.some((t: any)=>t.function.name==='inspect_github_skill')).toBe(true);
    expect(first.messages.some((m: any)=>/桌面 GitHub Skills|第三方技能目录元数据/.test(String(m.content)))).toBe(false);
    expect(first.messages).toContainEqual({ role: 'user', content: 'Find and inspect an open source skill.' });
    expect(h.requests[1].messages.some((m: any)=>m.role==='tool'&&m.tool_call_id==='inspect-wire'&&JSON.parse(m.content).commit===commit)).toBe(true);
    expect(first.toolChoice).toBeUndefined();expect(confirmations).toBe(0);
  });
  it('offers inspection in a read-only desktop workspace and rejects a forged install before native confirmation', async () => {
    workspacePermission = 'read_only';
    h.replies.push(reply('install_github_skill', { previewId: 'runtime-preview', skillId: id }, 'readonly-install'));
    await setup('chat').sendMessage('Install this skill.');
    const tools = h.requests[0].tools.map((tool: any) => tool.function.name);
    expect(tools).toContain('inspect_github_skill');
    expect(tools).not.toContain('install_github_skill');
    expect(tools).not.toContain('activate_skill');
    expect(lastAssistant().status).toBe('error');
    expect(confirmations).toBe(0);
    expect(installed).toEqual([]);
    expect(h.requests).toHaveLength(1);
  });
  it('does not offer Skills tools to Rhino and blocks a forged Rhino-origin tool call',async()=>{
    const runtime=setup();h.replies.push(reply('inspect_github_skill',{url:'https://github.com/fixture/skills'},'rhino-forged'),{content:'Desktop only.',toolCalls:[]});
    await runtime.sendMessage('Read this public skill.',[],undefined,undefined,undefined,'rhino');
    expect(lastAssistant().status).toBe('error');
    expect(h.requests).toHaveLength(1);
    expect(h.replies).toHaveLength(1);
    expect(h.requests[0].tools.some((t: any)=>isGithubSkillTool(t.function.name))).toBe(false);
    expect(h.invoke.mock.calls.filter(([command,args])=>command==='github_skills_request'&&args.request.operation!=='list')).toHaveLength(0);expect(confirmations).toBe(0);
  });
});
