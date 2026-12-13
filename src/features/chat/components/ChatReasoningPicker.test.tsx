import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRuntimeContextBudget } from '../context/chatRuntimeContext';
import { captureReasoningPreference, hasReasoningPreference, reasoningPreference, saveReasoningPreference } from '../runtime/chatReasoning';
import { ChatReasoningSelect } from './ChatReasoningPicker';

const base: ChatRuntimeContextBudget = { accountId: 'a'.repeat(64), model: 'custom', canonicalModelId: 'canonical',
  maxContextTokens: 128000, effectiveOutputReserveTokens: 4096, capacitySource: 'catalog', capacityRevision: 'v1' };
const configured = { ...base, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['ultra', 'none', 'invalid', 'high', 'none'] };
const render = (budget: ChatRuntimeContextBudget) =>
  renderToStaticMarkup(<ChatReasoningSelect budget={budget} value={reasoningPreference('a', budget)}
    onChange={() => {}} modelLabel="Custom" onChooseModel={() => {}} />);

describe('reasoning menu', () => {
  beforeEach(() => {
    const entries = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => entries.get(k), setItem: (k: string, v: string) => entries.set(k, v),
      removeItem: (k: string) => entries.delete(k) });
  });
  afterEach(() => vi.unstubAllGlobals());
  it('does not let old server results erase newer selections or attach them to another model', () => {
    saveReasoningPreference('a', configured, 'ultra');
    const captured = captureReasoningPreference('a', configured.model);
    saveReasoningPreference('a', configured, 'high');
    expect(captured?.({ ...configured, supportedReasoningEfforts: ['high'] })).toBeUndefined();
    expect(captureReasoningPreference('a', 'other')).toBeUndefined();
    expect(reasoningPreference('a', configured)).toBe('high');
  });
  it('shows only declared levels in protocol order and distinguishes none from the model default', () => {
    expect(render(base)).toBe('');
    expect(render(configured)).toContain('模型默认 · high');
    expect(render(configured)).toContain('type="range" min="0" max="3" step="1"');
    expect(render(configured)).toContain('value="0"');
    saveReasoningPreference('a', configured, 'none');
    expect(render(configured)).toContain('aria-valuetext="关闭 · none"');
    expect(render(configured)).toContain('value="1"');
    saveReasoningPreference('a', configured, 'ultra');
    expect(render(configured)).toContain('value="3"');
    expect(reasoningPreference('b', configured)).toBeUndefined();
    saveReasoningPreference('a', configured, '');
    expect(hasReasoningPreference('a')).toBe(false);
  });
  it.each([base, { ...configured, supportedReasoningEfforts: [] }, { ...configured, model: 'other' },
    { ...configured, accountId: 'b'.repeat(64) }, { ...configured, canonicalModelId: 'rebound' }])(
    'drops stale choices permanently on revocation, switches or old-server fallback', changed => {
      saveReasoningPreference('a', configured, 'ultra');
      expect(reasoningPreference('a', changed)).toBeUndefined();
      expect(reasoningPreference('a', configured)).toBeUndefined();
    });
});
