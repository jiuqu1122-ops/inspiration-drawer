import { describe, expect, it } from 'vitest';
import { createDshRequestId } from './chatTypes';

describe('wallet turn association', () => {
  it('keeps the same turn through automatic continuations while preserving unique request keys', () => {
    const first = createDshRequestId();
    expect(first).toMatch(/^dsh-turn-[a-z0-9]+-[a-z0-9]+$/);
    const ids = new Set([first]);
    let id = first;
    for (let step = 0; step < 8; step++) {
      id = createDshRequestId(id);
      expect(id.startsWith(first + '.step-')).toBe(true);
      expect(id.match(/\.step-/g)).toHaveLength(1);
      expect(id.length + '.dsh-r-team-123-6-s5'.length).toBeLessThan(128);
      ids.add(id);
    }
    expect(ids.size).toBe(9);
    expect(createDshRequestId()).not.toContain(first);
  });

  it('never reuses a foreign or malformed resume id', () => {
    for (const old of ['summary-1-a', 'dsh-turn-a-b.dsh-r2', 'dsh-turn-a-b.extra', 'dsh-turn-a-' + 'x'.repeat(150)]) {
      expect(createDshRequestId(old)).toMatch(/^dsh-turn-[a-z0-9]+-[a-z0-9]+$/);
    }
  });
});
