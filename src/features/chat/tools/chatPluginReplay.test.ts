import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { executeChatPluginDraft } from './chatPluginDraft';
import { ChatPluginReplay, detachedPanelEdits } from './chatPluginReplay';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const source = 'function Panel({React}) { return React.createElement("canvas"); }';
const draft = { name: 'mesh-view', description: '几何查看器', panel: { title: '网格', source } };
const history = [{ role: 'assistant', conversationId: 'a', toolCalls: [{ toolName: 'create_dsh_plugin',
  status: 'completed', argumentsJson: JSON.stringify(draft),
  resultJson: JSON.stringify({ saved: true, panelTitle:'网格', name: draft.name, version: '0.1.7' }) }] }] as unknown as ChatMessage[];
const signal = new AbortController().signal;
const ref = { name: draft.name, panel: { source: '@tested-panel' } };
beforeEach(() => vi.mocked(invoke).mockReset());
it('requires the original interaction to run again before accepting an edited package', async () => {
  const session = new ChatPluginReplay();
  vi.mocked(invoke).mockResolvedValueOnce({ passed:false, steps:['打开界面'], failedStep:'拖动视图' })
    .mockResolvedValueOnce({ passed:true, steps:['打开界面'] })
    .mockResolvedValueOnce({ passed:true, steps:['打开界面','拖动视图'] });
  await session.run({},'a',history,signal);
  const edited = { edits:[{ find:'"canvas"', replace:'"div"' }] };
  expect(await session.run(edited,'a',history,signal)).toMatchObject({ passed:false });
  expect(() => session.resolve(ref)).toThrow();
  await session.run({ edits:[{ find:'"div"', replace:'"canvas", {tabIndex:0}' }] },'a',history,signal);
  expect(session.resolve(ref)).toMatchObject({ ...draft, panel:{ source:expect.stringContaining('tabIndex'), revisionOf:'0.1.7' } });
});
it('limits reuse to a saved result in the active conversation', async () => {
  const session = new ChatPluginReplay();
  await expect(session.run({},'another',history,signal)).rejects.toThrow(/本对话/);
  expect(invoke).not.toHaveBeenCalled();
});

it('only accepts the host receipt for the next patch of the reviewed revision', async () => {
  const revised = { ...draft, panel: { ...draft.panel, revisionOf:'0.1.7' } };
  const context = { userText:'修复', conversationId:'a', messageId:'m', toolCallId:'t', recentMessages:[], approvedPluginDraftRoot:'C:/qa' };
  for (const version of ['0.1.0', '0.1.8']) {
    const name = draft.name + '-' + version + '.tgz';
    const path = 'C:/qa/dsh-plugins/46adb4d92dd037631ed0/' + name;
    vi.mocked(invoke).mockResolvedValueOnce({ saved:true, name:draft.name, version, panelTitle:draft.panel.title,
      installSpec:'file:' + path, files:[{ name, path, format:'tgz' }] });
    const save = executeChatPluginDraft(revised, context);
    if (version === '0.1.8') await expect(save).resolves.toMatchObject({ version });
    else await expect(save).rejects.toThrow(/回执/);
  }
});
it('recovers separated model edits only after a failed replay in the same message and round', () => {
  const baseline = { id:'dsh-r1-t1-base', messageId:'m', toolName:'test_plugin_panel', status:'completed', resultJson:'{"passed":false}' };
  const header = { id:'dsh-r3-t1-head', messageId:'m', toolName:'test_plugin_panel', status:'error', argumentsJson:'{}' };
  const tail = { id:'dsh-r3-t2-tail', messageId:'m', toolName:'tool', status:'error', argumentsJson:'{"edits":[{"find":"a","replace":"b"}]}' };
  const calls = [baseline, header, tail] as ChatToolCall[];
  expect(detachedPanelEdits(calls)).toBe(tail);
  expect(detachedPanelEdits(calls.slice(1))).toBeUndefined();
  expect(detachedPanelEdits([calls[0], calls[1], { ...calls[2], messageId:'other' }])).toBeUndefined();
  expect(detachedPanelEdits([calls[0], calls[1], { ...calls[2], id:'dsh-r4-t2-tail' }])).toBeUndefined();
});
