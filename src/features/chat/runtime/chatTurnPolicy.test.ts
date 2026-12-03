import { describe, expect, it } from 'vitest';
import { CHAT_TOOL_DEFINITIONS, getChatToolDefinitions } from '../tools/chatToolDefinitions';
import { userDisallowsWebSearch } from '../tools/chatWebSearch';
import {
  buildWebSearchTurnInstruction,
  buildRhinoTurnInstruction,
  canAcceptWebSearchQuery,
  classifyChatProviderOutcome,
  EMPTY_CHAT_RESULT_ERROR,
  MAX_WEB_SEARCH_QUERIES_PER_TURN,
  normalizeWebSearchQuery,
  preserveRhinoVisibleProgressForContinuation,
  appendRhinoVisibleProgress,
} from './chatTurnPolicy';

const searchArguments = (query: string) => JSON.stringify({ query });

describe('Rhino visible progress preservation', () => {
  it('keeps only user-visible content when a Rhino request continues', () => {
    expect(preserveRhinoVisibleProgressForContinuation('  Visible Rhino stage conclusion  '))
      .toBe('Visible Rhino stage conclusion\n\n');
    expect(preserveRhinoVisibleProgressForContinuation('\n  ')).toBe('');
  });

  it('appends a final failure without replacing prior visible conclusions or duplicating them', () => {
    expect(appendRhinoVisibleProgress('Stage conclusion.', 'Failure details.'))
      .toBe('Stage conclusion.\n\nFailure details.');
    expect(appendRhinoVisibleProgress('Stage conclusion.', 'Stage conclusion.')).toBe('Stage conclusion.');
    expect(appendRhinoVisibleProgress('Stage conclusion.', 'Updated stage conclusion.'))
      .toBe('Stage conclusion.\n\nUpdated stage conclusion.');
  });
});

describe('ordinary Chat turn policy', () => {
  it('completes nonempty content without tool calls', () => {
    expect(classifyChatProviderOutcome({
      content: '这是最终正文。',
      toolCallCount: 0,
      emptyRecoveryCount: 0,
    })).toBe('complete');
  });

  it('never turns an initial empty response into the old fake completion', () => {
    const outcome = classifyChatProviderOutcome({
      content: '   ',
      toolCallCount: 0,
      emptyRecoveryCount: 0,
    });
    expect(outcome).toBe('recover-empty');
    expect(EMPTY_CHAT_RESULT_ERROR).not.toBe('已完成。');
  });

  it('allows a visible recovery answer to complete', () => {
    expect(classifyChatProviderOutcome({
      content: '',
      toolCallCount: 0,
      emptyRecoveryCount: 0,
    })).toBe('recover-empty');
    expect(classifyChatProviderOutcome({
      content: '恢复请求返回了正文。',
      toolCallCount: 0,
      emptyRecoveryCount: 1,
    })).toBe('complete');
  });

  it('turns two consecutive empty responses into an error', () => {
    expect(classifyChatProviderOutcome({
      content: '',
      toolCallCount: 0,
      emptyRecoveryCount: 1,
    })).toBe('error-empty');
    expect(EMPTY_CHAT_RESULT_ERROR).toBe('模型未返回有效结果，请重试。');
  });

  it('does not treat reasoning-only output as a final answer', () => {
    expect(classifyChatProviderOutcome({
      content: '',
      reasoning: '内部推理不应成为用户可见答案',
      toolCallCount: 0,
      emptyRecoveryCount: 0,
    })).toBe('recover-empty');
  });

  it.each([1, 4, 12, 64, 255, 256])('allows distinct web search query %s', index => {
    const accepted = new Set<string>();
    for (let current = 1; current < index; current += 1) {
      accepted.add(`query ${current}`);
    }
    expect(canAcceptWebSearchQuery(accepted, searchArguments(`Query   ${index}`))).toBe(true);
  });

  it('blocks the 257th distinct web search query', () => {
    const accepted = new Set(Array.from({ length: 256 }, (_, index) => `query ${index + 1}`));
    expect(accepted.size).toBe(MAX_WEB_SEARCH_QUERIES_PER_TURN);
    expect(canAcceptWebSearchQuery(accepted, searchArguments('query 257'))).toBe(false);
  });

  it('blocks a duplicate normalized web search query', () => {
    const accepted = new Set(['same query']);
    expect(normalizeWebSearchQuery(searchArguments('  SAME   QUERY  '))).toBe('same query');
    expect(canAcceptWebSearchQuery(accepted, searchArguments('  SAME   QUERY  '))).toBe(false);
  });

  it('dedupes the same query within a source domain and admits it on another domain', () => {
    const scoped = (sourceDomain: string) => JSON.stringify({ query: '  ECONOMIC   Outlook  ', sourceDomain });
    const key = normalizeWebSearchQuery(scoped('Finance.Example.Org.'));
    expect(key).toBe('site:finance.example.org economic outlook');
    const accepted = new Set([key!]);
    expect(canAcceptWebSearchQuery(accepted, scoped('finance.example.org'))).toBe(false);
    expect(canAcceptWebSearchQuery(accepted, scoped('finance.example.net'))).toBe(true);
    expect(canAcceptWebSearchQuery(accepted, searchArguments('economic outlook'))).toBe(true);
    expect(canAcceptWebSearchQuery(accepted, scoped('https://finance.example.org/latest'))).toBe(false);
    expect(canAcceptWebSearchQuery(accepted, JSON.stringify({ query: 'economic outlook', source_domain: 'finance.example.org' }))).toBe(false);
  });

  it('guides Rhino modeling workflows to verify the result before finishing', () => {
    const instruction = buildRhinoTurnInstruction();
    expect(instruction).toContain('only open Grasshopper');
    expect(instruction).toContain('solve, and verify');
    expect(instruction).toContain('Do not repeat successful writes');
    expect(instruction).toContain('at most one targeted correction');
    expect(instruction).toContain('do not issue a long series of speculative graph edits');
  });

  it('removes web_search at the limit and requires synthesis from gathered sources', () => {
    const definitions = getChatToolDefinitions('请联网搜索最新资料', false, false);
    expect(definitions.some(tool => tool.function.name === 'web_search')).toBe(false);
    const instruction = buildWebSearchTurnInstruction(
      MAX_WEB_SEARCH_QUERIES_PER_TURN,
      '2026-09-08',
    );
    expect(instruction).toContain('基于已有来源处理');
    expect(instruction).toContain('完成交付');
  });

  it('offers Rhino semantic search without forcing a search on every turn', () => {
    const instruction = buildWebSearchTurnInstruction(0, '2026-11-19', { semanticDecision: true });
    expect(instruction).toContain('RHINO_WEB_SEARCH_DECISION_V1');
    expect(instruction).toContain('complete user goal');
    expect(instruction).toContain('do not rely on fixed trigger words');
    expect(instruction).not.toContain('first call web_search');
    const afterSearch = buildWebSearchTurnInstruction(1, '2026-11-19', { semanticDecision: true });
    expect(afterSearch).toContain('sources already suffice');
    expect(afterSearch).toContain('continue modeling');
  });

  it('lets desktop Chat decide when web search is needed', () => {
    const instruction = buildWebSearchTurnInstruction(0, '2026-11-25');
    expect(instruction).toContain('按需调用 web_search');
    expect(instruction).toContain('普通问答可直接回答');
    expect(instruction).toContain('用户要求离线');
  });

  it('uses explicit offline instructions as a veto while allowing research about offline products', () => {
    for (const text of ['读附件，不要联网。', '只根据附件作答', '本轮请离线分析。', 'Check this without browsing.',
      'Please do not search the web.', 'No network access.']) expect(userDisallowsWebSearch(text)).toBe(true);
    for (const text of ['请联网查询哪些设备支持离线模式。', 'Read first, then search the web.',
      "Don't search the local project, check the web."]) expect(userDisallowsWebSearch(text)).toBe(false);
  });

  it('uses the centralized search limit in the provider tool description', () => {
    const webSearch = CHAT_TOOL_DEFINITIONS.find(tool => tool.function.name === 'web_search');
    expect(webSearch?.function.description).toContain(`最多执行 ${MAX_WEB_SEARCH_QUERIES_PER_TURN} 组搜索`);
    expect(webSearch?.function.parameters).toMatchObject({
      properties: { queries: { maxItems: 4, items: { properties: { sourceDomain: { type: ['string', 'null'] } } } } },
      required: ['queries'],
    });
  });
});
