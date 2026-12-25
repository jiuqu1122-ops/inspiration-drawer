import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatTurnOrder } from '../model/chatTurnOrder';
import type { ChatMessage } from '../model/chatTypes';
import { ChatMessageList } from './ChatMessageList';

const at = (day: number, hour: number, minute: number) => new Date(2026, 0, day, hour, minute).getTime();
const user = (id: string, createdAt: number): ChatMessage => ({
  id, createdAt, content: id, role: 'user', conversationId: 'test', status: 'completed', attachments: [], toolCalls: [],
});
const render = (...messages: ChatMessage[]) => renderToStaticMarkup(<ChatMessageList messages={chatTurnOrder(messages)}
  visible loading={false} loadingOlder={false} hasMore onLoadOlder={() => {}} onRetry={() => {}} />);
const headings = (html: string) => Array.from(html.matchAll(/<time class="chat-day-heading"[^>]*>([^<]+)<\/time>/g), m => m[1]);

describe('chat calendar headings', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(at(4, 11, 16));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('labels the first message of each local day and keeps individual times and full dates', () => {
    const html = render(user('去年', at(0, 15, 5)), user('较早', at(2, 23, 59)),
      user('前一天', at(3, 23, 58)), user('问题', at(4, 9, 25)), user('追问', at(4, 10, 2)));
    expect(headings(html)).toEqual(['2025年12月31日 15:05', '1月2日 23:59', '昨天 23:58', '今天 9:25']);
    expect(html).toContain('title="2026年1月4日 09:25">今天 09:25</time>');
    const footers = Array.from(html.matchAll(/class="chat-message__meta"><time[^>]*>([^<]+)<\/time>/g), m => m[1]);
    expect(footers).toEqual(['2025年12月31日 15:05', '1月2日 23:59', '昨天 23:58', '今天 09:25', '今天 10:02']);
  });

  it('recognizes yesterday even on New Year’s Day', () => {
    vi.setSystemTime(at(1, 0, 1));
    expect(headings(render(user('去年', at(0, 23, 59))))).toEqual(['昨天 23:59']);
  });

  const question = user('问题', at(3, 23, 58));
  const answer: ChatMessage = { ...user('答复', at(3, 23, 59)), role: 'assistant', generationCompletedAt: at(4, 0, 6) };
  const note = user('chat-user-steering-note', at(4, 0, 2));

  it('shows the date after the assistant actions on every reply, including older records without a completion time', () => {
    const times = [at(0, 15, 5), at(2, 23, 59), at(3, 13, 59), at(4, 9, 25), at(4, 10, 2)];
    const html = render(...times.map((time, i): ChatMessage => ({ ...user('答复' + i, time), role: 'assistant' })));
    const footers = Array.from(html.matchAll(/重新生成<\/button><time[^>]*>([^<]+)<\/time>/g), m => m[1]);
    expect(footers).toEqual(['2025年12月31日 15:05', '1月2日 23:59', '昨天 13:59', '今天 09:25', '今天 10:02']);
  });

  it('dates an overnight answer by its completion and moves the heading above an earlier supplement', () => {
    expect(headings(render(question, answer))).toEqual(['昨天 23:58', '今天 0:06']);
    const html = render(question, answer, note);
    expect(headings(html)).toEqual(['昨天 23:58', '今天 0:02']);
    expect(html).toMatch(/今天 0:02.*chat-user-steering-note.*答复.*复制.*重新生成.*>今天 00:06<\/time>/s);
    expect(html).toContain('>今天 00:02</time>');
  });

  it('does not jump back to yesterday during a live turn after a midnight supplement', () => {
    const html = render(question, { ...answer, status: 'streaming', generationCompletedAt: undefined, content: '' }, note);
    expect(headings(html)).toEqual(['昨天 23:58', '今天 0:02']);
    expect(html).not.toMatch(/class="chat-message__actions"[^>]*>.*?<time\b/s);
  });

  it('retains the timestamp of a legacy reply without moving the next day heading backwards', () => {
    const html = render(question, { ...answer, generationCompletedAt: undefined }, note, user('追问', at(4, 0, 9)));
    expect(headings(html)).toEqual(['昨天 23:58', '今天 0:02']);
    expect(html).toMatch(/重新生成<\/button><time[^>]*>昨天 23:59<\/time>/);
  });

  it('skips invalid timestamps without breaking the surrounding day', () => {
    const html = render(user('无时间', 0), question, user('无效', NaN), user('超出范围', 1e20), user('补充', at(3, 23, 59)));
    expect(headings(html)).toEqual(['昨天 23:58']);
    expect(html).not.toMatch(/Invalid Date|1970年|NaN/);
  });

  it('moves the first heading when an earlier page is prepended', () => {
    const latest = user('最近消息', at(4, 10, 30));
    expect(headings(render(latest))).toEqual(['今天 10:30']);
    expect(headings(render(question, user('更早消息', at(4, 8, 15)), latest))).toEqual(['昨天 23:58', '今天 8:15']);
  });
});
