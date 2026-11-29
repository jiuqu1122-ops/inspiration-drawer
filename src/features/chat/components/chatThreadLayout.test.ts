// Static regressions for the two different DOM branches (scrollable messages and fixed footer).
// @ts-expect-error This Vitest-only stylesheet check runs in Node.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css: string = readFileSync(new URL('./chat.css', import.meta.url), 'utf8');
const rule = (selector: string) => css.split(`${selector} {`)[1]?.split('}')[0] ?? '';

describe('对话消息列和输入框', () => {
  it('uses one pane-relative width for messages and composer, independent of viewport or preview width', () => {
    expect(rule('.chat-shell--styled .chat-main')).toContain('100cqi');
    expect(rule('.chat-shell--styled .chat-main')).toContain('grid-template-columns: minmax(0, 1fr)');
    for (const selector of ['.chat-shell--styled .chat-message-list__content', '.chat-shell--styled .chat-composer-wrap']) {
      expect(rule(selector)).toContain('width: var(--chat-thread-width)');
    }
    expect(rule('.chat-shell--styled .chat-message-list')).toContain('scrollbar-gutter: stable both-edges');
    expect(rule('.chat-shell--styled .chat-message--assistant .chat-message__body')).toContain('max-width: 100%');
  });
  it('keeps welcome composition and right-aligned user bubbles separate from full-width assistant replies', () => {
    expect(rule('.chat-shell--styled .chat-main--welcome > .chat-composer-wrap')).toContain('grid-row: 4');
    expect(rule('.chat-message--user')).toContain('align-items: flex-end');
    expect(rule('.chat-message--user .chat-message__body')).toContain('width: fit-content');
  });
});
