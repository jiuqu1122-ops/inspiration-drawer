import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChatHarnessJobs } from './ChatHarnessJobs';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

describe('ChatHarnessJobs entry', () => {
  it('offers a manual fixed task and an independent lookup, with no model or project input', () => {
    const html = renderToStaticMarkup(<ChatHarnessJobs conversationId="A" />);
    expect(html.match(/<button[^>]*>([^<]*)<\/button>/g)).toEqual(['<button type="button">生成统计</button>', '<button type="button">查询状态</button>']);
    expect(html).toContain('只读本机已保存的消息');
    expect(html).toContain('不调用模型');
    expect(html).not.toMatch(/<input|<textarea|取消任务/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not create a conversation when no session is selected', () => {
    const html = renderToStaticMarkup(<ChatHarnessJobs conversationId="" />);
    expect(html).toContain('请先打开会话');
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(invoke).not.toHaveBeenCalled();
  });
});
