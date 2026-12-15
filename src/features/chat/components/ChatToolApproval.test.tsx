import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import { ChatToolApproval } from './ChatToolApproval';

const awaitingCall = (toolName: string, args: Record<string, unknown> = {}): ChatToolCall => ({
  id: 'current-call', messageId: 'assistant-test', toolName,
  argumentsJson: JSON.stringify(args), status: 'awaiting-approval', createdAt: 1_000,
});
const desktop = awaitingCall('desktop_control', { operation: 'list_windows', appId: 'MSEdge' });

function renderApproval(call: ChatToolCall) {
  const onResolve = vi.fn<(id: string, approved: boolean) => Promise<void>>().mockResolvedValue(undefined);
  const html = renderToStaticMarkup(<ChatToolApproval call={call} onResolve={onResolve} />);
  expect(onResolve).not.toHaveBeenCalled();
  return html;
}

const detailsSection = /<details\b[^>]*>.*?<\/details>/s;
const text = (html: string) => html.replace(/<[^>]+>/g, '').trim();
const buttonLabels = (html: string) => {
  const actions = html.match(/<div class="chat-approval__actions">(.*?)<\/div>/s)?.[1] ?? '';
  return Array.from(actions.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs), ([, body]) => text(body));
};

describe('ChatToolApproval', () => {
  it('distinguishes editing a draft from saving it in the existing approval card', () => {
    const create = renderApproval(awaitingCall('canvas_create_workflow_draft', { workflowDraft: { name: '产品摄影' } }));
    expect(text(create.replace(detailsSection, ''))).toContain('创建工作流草稿？产品摄影');
    const edit = renderApproval(awaitingCall('canvas_update_workflow_draft', { action: 'set_language' }));
    expect(edit).toContain('更新工作流草稿？');
    const save = renderApproval(awaitingCall('canvas_update_workflow_draft', { action: 'save_draft_as_workflow' }));
    expect(save).toContain('保存工作流并添加到画布？');
    expect(save).toContain('保存后不会自动运行。');
    expect(buttonLabels(save).sort()).toEqual(['允许一次', '拒绝'].sort());
  });

  it('keeps cancellation in the header, then the full proposal, details and decision buttons', () => {
    const html = renderApproval(desktop);
    expect(html).toMatch(/chat-prompt__header.*操作确认.*<button type="button" class="chat-prompt__close" aria-label="关闭并取消".*chat-approval__copy.*<details.*操作详情.*chat-approval__actions/s);
    expect(html).not.toContain('chat-approval__eyebrow');
  });

  it('把 list_windows 描述为查看 Microsoft Edge 窗口，完整参数保留在详情中', () => {
    const html = renderApproval(desktop);
    const prompt = html.replace(detailsSection, '');
    expect(text(prompt)).toContain('Microsoft Edge');
    expect(text(prompt)).toContain('窗口');
    expect(buttonLabels(prompt).sort()).toEqual(['允许一次', '拒绝'].sort());

    const details = html.match(detailsSection)?.[0] ?? '';
    expect(details).toMatch(/&quot;operation&quot;\s*:\s*&quot;list_windows&quot;/);
    expect(details).toMatch(/&quot;appId&quot;\s*:\s*&quot;MSEdge&quot;/);
  });

  it('不截断详情中待批准的文件内容', () => {
    const content = '0123456789'.repeat(700) + 'END_OF_FILE';
    const html = renderApproval(awaitingCall('local_project', { operation: 'write', path: 'notes.txt', content }));
    const details = html.match(detailsSection)?.[0] ?? '';
    expect(details).toContain(content);
  });

  it('shows the entire project command and working directory before the approval buttons', () => {
    const command = '.\\prepare.ps1\n.\\check.ps1';
    const preview = renderApproval(awaitingCall('local_project', { operation: 'run', path: 'scripts', command })).replace(detailsSection, '');
    expect(preview).toContain(`<pre class="chat-approval__command">${command}</pre>`);
    expect(text(preview)).toContain('工作目录 · scripts');
    expect(preview.indexOf(command)).toBeLessThan(preview.indexOf('允许一次'));
  });

  it.each(['pending', 'running', 'completed', 'cancelled', 'declined', 'error'] as const)(
    '状态为 %s 时不渲染审批入口', status => {
      expect(renderApproval({ ...desktop, status })).toBe('');
    },
  );

  it('让等待确认的批量图片任务沿用对话式确认', () => {
    expect(renderApproval(awaitingCall('batch_image_operation'))).toBe('');
  });
  it('让同一张确认卡提供保存和安装两种操作', () => {
    const html = renderApproval({ ...awaitingCall('create_dsh_plugin', { name: 'fixture-cmf' }),
      resultJson: JSON.stringify({ proposal: { pluginDraftRoot: 'C:/workspace' } }) });
    expect(buttonLabels(html)).toEqual(['拒绝', '仅保存', '保存并安装']);
    expect(html).toContain('插件代码会在本机运行');
  });

  it('对已核验的已安装插件提供本轮全部允许', () => {
    const call = awaitingCall('dsh_plugin__0123456789abcdef_scrape_webpage');
    const resultJson = JSON.stringify({ proposal: { pluginBundle: 'dsh-scrape-webpage', pluginTool: 'scrape_webpage' } });
    expect(buttonLabels(renderApproval({ ...call, resultJson }))).toEqual(['拒绝', '本轮全部允许', '允许一次']);
    expect(buttonLabels(renderApproval(call))).toEqual(['拒绝', '允许一次']);
    expect(buttonLabels(renderApproval({ ...call, toolName: 'plugin_manager', resultJson }))).toEqual(['拒绝', '允许一次']);
  });

  it.each([
    { mode: '按层', offer: { creditsPerRequest: '51', creditsPerOutputImage: '3' }, prices: ['3 积分/层（含底图）', '预留 51 积分'] },
    { mode: '按次', offer: { creditsPerRequest: '24' }, prices: ['本次拆分 24 积分'] },
  ])('PSD $mode 报价保留源图、分层要求和原动作文案', ({ offer, prices }) => {
    const prompt = '音箱单独一层';
    const html = renderApproval({
      ...awaitingCall('create_layered_psd', { prompt }),
      resultJson: JSON.stringify({ proposal: { sourceName: '录音室.png', prompt, offer } }),
    });
    const proposal = html.replace(detailsSection, '');
    for (const copy of ['录音室.png', prompt, ...prices]) expect(text(proposal)).toContain(copy);
    expect(buttonLabels(proposal).sort()).toEqual(['使用图层拆分', '不用'].sort());
  });
});
