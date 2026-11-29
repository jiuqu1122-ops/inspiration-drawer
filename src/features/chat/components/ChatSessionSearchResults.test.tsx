import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatConversation } from '../model/chatTypes';
import { ChatSessionSearchResults } from './ChatSessionSearchResults';

// Node-only Vitest: retain the component's state between SSR renders and drive its effect with fake timers.
const ui = vi.hoisted(() => ({ states: new Map<string, unknown>(), effect: () => () => {}, search: vi.fn() }));
vi.mock('react', async load => {
  const react = await load<typeof import('react')>();
  return { ...react, useState<T>(initial?: T) {
    const key = react.useId();
    if (!ui.states.has(key)) ui.states.set(key, initial);
    return [ui.states.get(key), (value: T) => ui.states.set(key, value)];
  }, useEffect(effect: () => () => void) { ui.effect = effect; } };
});
vi.mock('../storage/chatSessionHistory', () => ({ searchChatSessionHistory: ui.search }));
const rows: ChatConversation[] = ['first', 'second'].map((id, i) => ({ id, title: `标题 ${id}`, model: 'private',
  updatedAt: 10 - i, createdAt: 0, archived: false, firstUserMessage: '不随搜索发送' }));
const render = (query: string) => renderToStaticMarkup(<ChatSessionSearchResults conversations={rows} query={query}
  renderRows={items => items.map(item => <button key={item.id} data-id={item.id}>{item.title}</button>)} />);

beforeEach(() => {
  ui.states.clear(); ui.search.mockReset(); vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('history search result states', () => {
  it('debounces reads; a late response for a previous query cannot displace selectable original rows', async () => {
    let late!: (ids: Set<string>) => void;
    ui.search.mockReturnValueOnce(new Promise<Set<string>>(resolve => { late = resolve; }));
    ui.search.mockResolvedValueOnce(new Set(['second']));
    expect(render('旧')).toContain('正在搜索');
    const oldCleanup = ui.effect();
    await vi.advanceTimersByTimeAsync(239);
    expect(ui.search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.search).toHaveBeenCalledWith('旧', ['first', 'second'], expect.any(AbortSignal));
    oldCleanup();
    expect(render('新')).not.toContain('没有匹配');
    const cleanup = ui.effect();
    await vi.advanceTimersByTimeAsync(240);
    late(new Set(['first'])); await Promise.resolve();
    const html = render('新');
    expect(html).toContain('data-id="second"'); expect(html).not.toContain('data-id="first"');
    cleanup();
  });

  it('distinguishes failure from no hits and does not send a search dismissed before debounce', async () => {
    render('关闭'); ui.effect()();
    await vi.advanceTimersByTimeAsync(240); expect(ui.search).not.toHaveBeenCalled();
    ui.search.mockRejectedValueOnce(new Error('原库不可读'));
    render('失败'); const cleanup = ui.effect();
    await vi.advanceTimersByTimeAsync(240);
    expect(render('失败')).toContain('重试搜索'); expect(render('失败')).not.toContain('没有匹配');
    cleanup();
    ui.search.mockResolvedValueOnce(new Set());
    render('无结果'); const nextCleanup = ui.effect();
    await vi.advanceTimersByTimeAsync(240); expect(render('无结果')).toContain('没有匹配的会话');
    nextCleanup();
  });
});
