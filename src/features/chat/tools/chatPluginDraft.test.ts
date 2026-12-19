import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { ChatMessage, ChatToolCall, ChatToolExecutor } from '../model/chatTypes';
import { CREATE_DSH_PLUGIN, executeChatPluginDraft, requestedPluginDraft, savedPluginRevision } from './chatPluginDraft';
import { ChatPluginReplay, TEST_PLUGIN_PANEL } from './chatPluginReplay';
import { routeChatToolCall } from './chatToolRouter';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const conversationId = 'chat-conversation-one';
const root = 'C:/fixture';
const original = { name: 'mesh-view', description: '查看器',
  panel: { title: '网格', source: 'function Panel({ React }) { return React.createElement("div"); }' } };
const updated = { ...original, panel: { ...original.panel, revisionOf: '0.1.0', source: original.panel.source.replace('div', 'section') } };
const receipt = (version: string) => {
  const id = '46adb4d92dd037631ed0';
  const name = original.name + '-' + version + '.tgz';
  const path = root + '/dsh-plugins/' + id + '/' + name;
  return { name: original.name, saved: true, version, panelTitle: original.panel.title,
    files: [{ id: 'plugin-draft-' + id, name, format: 'tgz', path }], installSpec: 'file:' + path };
};
const saved = { ...receipt('0.1.0'), installation: { installed: true, message: '已安装' } };
const call = (messageId: string, toolName: string, args: unknown, result: unknown): ChatToolCall => ({
  id: 'c-' + messageId, messageId, toolName, status: 'completed', createdAt: 1,
  argumentsJson: JSON.stringify(args), resultJson: JSON.stringify(result),
});
function turn(userText = '继续优化') {
  const message = (id: string, role: ChatMessage['role'], content: string, createdAt: number): ChatMessage =>
    ({ id, role, content, createdAt, conversationId, status: 'completed', attachments: [], toolCalls: [] });
  const first = message('first', 'user', '帮我创建一个插件并安装', 1);
  const answer = message('answer', 'assistant', '已保存并安装。', 2);
  answer.toolCalls.push(call(answer.id, CREATE_DSH_PLUGIN, original, saved));
  const user = message('user', 'user', userText, 3);
  const current = message('current', 'assistant', '', 4);
  current.status = 'streaming';
  const history = [first, answer, user, current];
  const context = { userText, conversationId, messageId: current.id, toolCallId: 'create-new',
    executionSource: 'desktop' as const, productProfile: 'chat' as const, recentMessages: history };
  const revision = () => savedPluginRevision(history, conversationId, current.id, userText);
  const executor: ChatToolExecutor = (_, args, execution) => executeChatPluginDraft(args, execution);
  const route = (args: Record<string, unknown> = updated) => routeChatToolCall({
    name: CREATE_DSH_PLUGIN, args, context, workspacePermission: 'full', executor,
  });
  return { history, user, current, answer, context, revision, route };
}

describe('saved plugin revisions', () => {
  beforeEach(() => vi.mocked(invoke).mockReset());

  it('saves the next patch through the native checks without inheriting installation', async () => {
    const { history, current, revision, route } = turn();
    expect(revision()).toEqual({ name: original.name, version: '0.1.0', canReplay: true });
    const session = new ChatPluginReplay();
    const ipc = vi.mocked(invoke).mockResolvedValueOnce({ passed: true, steps: ['打开面板'] })
      .mockResolvedValueOnce({ passed: true, steps: ['打开面板'] })
      .mockResolvedValueOnce(root).mockResolvedValueOnce({ prepared: true }).mockResolvedValueOnce(receipt('0.1.1'));
    for (const args of [{ name: original.name }, { edits: [{ find: 'div', replace: 'section' }] }]) {
      const result = await session.run(args, conversationId, history, new AbortController().signal);
      current.toolCalls.push(call(current.id, TEST_PLUGIN_PANEL, args, result));
    }
    const args = session.resolve({ name: original.name, panel: { source: '@tested-panel' } });
    expect(args).toEqual(updated);
    await expect(route(args)).resolves.toMatchObject({ requiresApproval: false, result: receipt('0.1.1') });
    expect(ipc.mock.calls.map(([, payload]) => (payload as { request: { operation: string } }).request.operation))
      .toEqual(['plugin_panel_replay', 'plugin_panel_replay', 'plugin_draft_workspace', 'plugin_draft_prepare', 'plugin_draft_create']);
    expect(ipc.mock.calls[4][1]).toMatchObject({ conversationId, request: { expectedRoot: root, draft: updated } });
  });

  it('allows a chained revision only from the latest matching saved patch', () => {
    const { answer, revision } = turn('继续优化这个插件的界面');
    answer.toolCalls = [call(answer.id, CREATE_DSH_PLUGIN, updated, receipt('0.1.1'))];
    expect(revision()).toEqual({ name: original.name, version: '0.1.1', canReplay: true });
    answer.toolCalls[0].resultJson = JSON.stringify(receipt('0.1.2'));
    expect(revision()).toBeUndefined();
  });

  it('can repair an unsaved draft with the same name without bringing forward its installation request', async () => {
    const { answer, revision, route } = turn('继续修复');
    answer.status = 'error';
    answer.toolCalls[0] = { ...answer.toolCalls[0], status: 'error', resultJson: JSON.stringify({ kind: 'plugin_draft_repair' }) };
    expect(revision()).toBeUndefined();
    await expect(route({ ...original, name: 'other-name' })).rejects.toThrow('上一轮唯一');
    const ipc = vi.mocked(invoke).mockResolvedValueOnce(root)
      .mockResolvedValueOnce({ prepared: true }).mockResolvedValueOnce(receipt('0.1.0'));
    await expect(route(original)).resolves.toMatchObject({ requiresApproval: false, result: receipt('0.1.0') });
    expect(ipc).toHaveBeenCalledTimes(3);
  });

  it.each(['继续优化文档', '不要继续优化', '怎么优化这个插件？', '优化两个插件', '另做个插件', '继续优化并安装', '继续'])(
    'does not infer a revision or reuse an install request for %s', text => {
      const { revision, context } = turn(text);
      expect(revision()).toBeUndefined();
      expect(requestedPluginDraft(context)).not.toBe('install');
    });

  it.each(['foreign chat', 'second plugin', 'other delivery', 'new topic', 'attachment', 'failed', 'foreign call', 'unknown', 'bad archive'])(
    'does not look past ambiguous or untrusted history: %s', async reason => {
      const { answer, history, user, revision, route } = turn();
      const prior = answer.toolCalls[0];
      switch (reason) {
        case 'foreign chat': answer.conversationId = 'another'; break;
        case 'second plugin': answer.toolCalls.push({ ...prior, id: 'second' }); break;
        case 'other delivery': answer.toolCalls.push(call(answer.id, 'create_agent', {}, { created: true })); break;
        case 'new topic': history.splice(2, 0, { ...user, id: 'new', content: '写一篇文章' },
          { ...answer, id: 'other', content: '文章', toolCalls: [] }); break;
        case 'attachment': user.attachments.push({ type: 'file', id: 'input', messageId: user.id, path: 'D:/other.tgz', createdAt: 4 }); break;
        case 'failed': prior.status = 'error'; break;
        case 'foreign call': prior.messageId = 'foreign'; break;
        case 'unknown': prior.resultJson = JSON.stringify({ ...saved, outcomeUnknown: true }); break;
        case 'bad archive': prior.resultJson = JSON.stringify({ ...saved, installSpec: 'file:C:/other.tgz' }); break;
      }
      expect(revision()).toBeUndefined();
      await expect(route()).rejects.toThrow('上一轮唯一');
      expect(invoke).not.toHaveBeenCalled();
    });

  it('reports the host limitation for source-only packages without creating a new one', async () => {
    const { answer, route, revision } = turn();
    const sourceOnly = { ...original, panel: undefined, source: 'export function apply(ctx) {}' };
    answer.toolCalls = [call(answer.id, CREATE_DSH_PLUGIN, sourceOnly, { ...saved, panelTitle: undefined })];
    expect(revision()?.canReplay).toBe(false);
    await expect(route(sourceOnly)).rejects.toThrow('没有面板');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('refuses untested drafts, other packages, permission changes, unchanged panels and stale revisions', async () => {
    const { current, route } = turn();
    await expect(route()).rejects.toThrow('复测');
    const proof = { name: original.name, passed: true, sourceRef: '@tested-panel' };
    current.toolCalls.push(call(current.id, TEST_PLUGIN_PANEL, {}, proof));
    for (const args of [original, { ...updated, name: 'other' }, { ...updated, source: 'export function apply(ctx) {}' },
      { ...updated, panel: { ...updated.panel, source: original.panel.source } },
      { ...updated, panel: { ...updated.panel, revisionOf: '0.1.9' } }]) {
      await expect(route(args)).rejects.toThrow('上一版同名');
    }
    current.toolCalls.push(call(current.id, TEST_PLUGIN_PANEL, {}, { ...proof, passed: false }));
    await expect(route()).rejects.toThrow('复测');
    expect(invoke).not.toHaveBeenCalled();
  });
});
