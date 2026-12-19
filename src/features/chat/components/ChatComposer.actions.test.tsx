import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage, PendingChatAttachment } from '../model/chatTypes';
import { ChatComposer } from './ChatComposer';
import { ChatAgentPanel } from './ChatAgentPanel';
import { ChatMessageList } from './ChatMessageList';
import { loadSelectableChatSkills } from '../skills/chatSkills';
import { skillMentions } from './chatComposerMenu';

type ComposerProps = ComponentProps<typeof ChatComposer>;
const noop = () => undefined;
const defaults: ComposerProps = {
  value: '', onChange: noop, attachments: [], onAttachmentsChange: noop,
  onSend: noop, onStop: noop, busy: false, stoppable: false,
  model: 'default', modelOptions: [], onModelChange: noop,
  imageModel: '', imageModelOptions: [], onImageModelChange: noop,
  imageAspectRatio: '', imageAspectRatioOptions: [], onImageAspectRatioChange: noop,
  imageResolution: '', imageResolutionOptions: [], onImageResolutionChange: noop,
};
const streaming = { busy: true, stoppable: true, canAppendToActiveTurn: true };
const attachment: PendingChatAttachment = { id: 'file-1', type: 'file', path: '需求.txt' };
const actionLabels = new Set(['发送', '发送追加消息', '停止生成', '正在执行工具']);

// Only inspect buttons: the textarea placeholder also talks about sending and appending.
function actionButtons(html: string) {
  return Array.from(html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs), ([, attrs, body]) => {
    const text = body.replace(/<[^>]+>/g, '').trim();
    const label = attrs.match(/\saria-label="([^"]+)"/)?.[1] ?? (text || attrs.match(/\stitle="([^"]+)"/)?.[1] || '');
    return { label, disabled: /\sdisabled(?:=|\s|$)/.test(attrs) };
  }).filter(({ label }) => actionLabels.has(label));
}

function composerActions(props: Partial<ComposerProps>) {
  return actionButtons(renderToStaticMarkup(<ChatComposer {...defaults} {...props} />));
}

describe('workbench and canvas draft menus', () => {
  it.each([false, true])('shows the Chinese product design guides in the picker and @ search (canvas %s)', canvas => {
    const skills = loadSelectableChatSkills();
    const guides = skills.filter(skill => skill.guide?.group === '产品设计 SOP');
    expect(guides).toHaveLength(10);
    const panel = renderToStaticMarkup(<ChatAgentPanel conversationId="chat" canvas={canvas} skills={skills}
      onChange={noop} onClose={noop} />);
    const search = (value: string) => renderToStaticMarkup(<ChatComposer {...defaults} workbench canvas={canvas}
      value={value} onChooseMention={async () => true} mentions={skillMentions(skills, canvas, undefined)} />);
    for (const html of [panel, search('@产品设计'), search('＠sop')]) {
      for (const skill of guides) {
        for (const text of [skill.name, skill.description, skill.guide!.example]) {
          expect(text).toMatch(/\p{Script=Han}/u);
          expect(html).toContain(text);
        }
        expect(html).not.toContain('编辑' + skill.name);
        expect(html).not.toContain('删除' + skill.name);
      }
    }
  });

  it.each([false, true])('shows the full selectable list for @, keeps references and scopes / commands (canvas %s)', canvas => {
    const render = (value: string) => renderToStaticMarkup(<ChatComposer {...defaults} value={value} workbench canvas={canvas}
      onWorkspaceCommand={noop} onChooseWorkflow={canvas ? noop : undefined} onReference={noop} onChooseMention={async () => true}
      mentions={[
        { kind: 'local', id: 'abc', label: '智能体', name: '设计师', description: '设计产品' },
        { kind: 'dsh', provider: 'filesystem', projectRevision: 'rev', label: 'DSH', name: 'CAD 建模', description: '模型分析' },
      ]} />);
    const menu = render('帮我@');
    expect(menu).toContain('设计师');
    expect(menu).toContain('CAD 建模');
    expect(menu).toContain(canvas ? '引用其他会话' : '引用文件或会话');
    expect(render('＠cad')).not.toContain('设计师');
    expect(render('＠cad')).toContain('CAD 建模');
    const commands = render('/');
    expect(commands).toContain('/agent');
    expect(commands).toContain('/compact');
    expect(commands).toContain('/export');
    expect(commands.includes('/workflow')).toBe(canvas);
    expect(commands.includes('/permission')).toBe(!canvas);
    expect(commands.includes('/plan')).toBe(!canvas);
  });
});

describe('ChatComposer 发送与停止', () => {
  it.each([
    { draft: '空草稿', value: '', attachments: [], disabled: true },
    { draft: '纯空白', value: ' \n\t ', attachments: [], disabled: true },
    { draft: '有正文', value: '请看需求', attachments: [], disabled: false },
    { draft: '仅附件', value: '', attachments: [attachment], disabled: false },
  ])('空闲时只显示发送：$draft', ({ value, attachments, disabled }) => {
    expect(composerActions({ value, attachments })).toEqual([{ label: '发送', disabled }]);
  });

  it.each(['', ' \n\t '])('生成中，草稿为 %j 时只显示可用的停止', value => {
    expect(composerActions({ ...streaming, value })).toEqual([{ label: '停止生成', disabled: false }]);
  });

  it('执行不可中断的工具且草稿为空白时，只显示禁用的工具按钮', () => {
    expect(composerActions({ busy: true, stoppable: false, value: ' \n\t ' })).toEqual([
      { label: '正在执行工具', disabled: true },
    ]);
  });

  it.each([
    { draft: '可直接追加的正文', value: '补充尺寸', attachments: [], canAppendToActiveTurn: true },
    { draft: '需排队的正文', value: '补充尺寸', attachments: [], canAppendToActiveTurn: false },
    { draft: '仅附件', value: '', attachments: [attachment], canAppendToActiveTurn: true },
  ])('生成中，发送箭头替换停止按钮：$draft', ({ value, attachments, canAppendToActiveTurn }) => {
    for (const stoppable of [true, false]) {
      expect(composerActions({ ...streaming, stoppable, value, attachments, canAppendToActiveTurn })).toEqual([
        { label: '发送追加消息', disabled: false },
      ]);
    }
  });
});

describe('ChatMessageList 生成中操作', () => {
  it('流式助手消息内不重复显示停止按钮', () => {
    const message: ChatMessage = {
      id: 'assistant-1', conversationId: 'conversation-1', role: 'assistant', status: 'streaming',
      content: '已经生成的部分回答', createdAt: 1_000, attachments: [], toolCalls: [],
    };
    const props = {
      messages: [message], visible: true, loading: false, loadingOlder: false, hasMore: false,
      onLoadOlder: noop, onRetry: noop,
      onStop: noop, // The previous inline stop was only rendered when a handler was supplied.
    };
    const html = renderToStaticMarkup(<ChatMessageList {...props} />);
    expect(html).toContain(message.content);
    expect(actionButtons(html).map(button => button.label)).not.toContain('停止生成');
  });

  it('shows the same regenerate action for all assistant tool outcomes', () => {
    const user: ChatMessage = { id: 'user-1', conversationId: 'c1', role: 'user', status: 'completed',
      content: '帮我创建一个智能体', createdAt: 1, attachments: [], toolCalls: [] };
    const draft = { name: '审阅助手', description: '审阅材料', triggers: ['审阅'], instructions: '核对原文。' };
    const save: ChatMessage['toolCalls'][number] = { id: 'save', messageId: 'assistant-1', toolName: 'create_agent',
      argumentsJson: JSON.stringify(draft), status: 'error', createdAt: 2 };
    const assistant: ChatMessage = { ...user, id: save.messageId, role: 'assistant', status: 'error',
      content: 'DSH 任务中断，未确认最终完成。', toolCalls: [save], dshTurnId: 'turn-1' };
    const render = (toolCalls: ChatMessage['toolCalls']) => renderToStaticMarkup(<ChatMessageList
      messages={[user, { ...assistant, toolCalls }]} visible loading={false} loadingOlder={false} hasMore={false}
      onLoadOlder={noop} onRetry={noop} />);
    for (const calls of [
      [],
      [save],
      [save, { ...save, id: 'other', argumentsJson: JSON.stringify({ ...draft, name: '另一位助手' }) }],
      [save, { ...save, id: 'paid', toolName: 'generate_image', status: 'completed' as const }],
      [{ ...save, status: 'completed' as const }],
    ]) {
      const html = render(calls);
      expect(html).toContain('重新生成</button>');
    }
  });

  it('shows regenerate on both the historical plugin failure and the saved plugin', () => {
    const user: ChatMessage = { id: 'plugin-user', conversationId: 'c1', role: 'user', status: 'completed',
      content: '帮我给标注插件加上项目管理', createdAt: 1, attachments: [], toolCalls: [] };
    const failure: ChatMessage = { ...user, id: 'plugin-failure', role: 'assistant', status: 'error', createdAt: 2,
      content: '插件界面的 JavaScript 语法有误，请修正后再保存。',
      toolCalls: [{ id: 'bad-draft', messageId: 'plugin-failure', toolName: 'create_dsh_plugin', status: 'error',
        argumentsJson: '{}', resultJson: JSON.stringify({ error: '插件界面的 JavaScript 语法有误，请修正后再保存。' }), createdAt: 2 }] };
    const saved: ChatMessage = { ...failure, id: 'plugin-saved', status: 'completed', createdAt: 4, content: '已保存插件包',
      toolCalls: [...failure.toolCalls, { id: 'saved-draft', messageId: 'plugin-saved', toolName: 'create_dsh_plugin',
        status: 'completed', argumentsJson: '{}', resultJson: '{"saved":true}', createdAt: 4 }] };
    const html = renderToStaticMarkup(<ChatMessageList
      messages={[user, failure, { ...user, id: 'retry-message', content: '重试', createdAt: 3 }, saved]}
      visible loading={false} loadingOlder={false} hasMore={false} onLoadOlder={noop} onRetry={noop} />);
    expect(html.match(/重新生成<\/button>/g)).toHaveLength(2);
  });
});
