import { describe, expect, it } from 'vitest';
import {
  APP_FONT_SIZE_OPTIONS,
  DEFAULT_APP_FONT_SIZE,
  getAppFontScale,
  normalizeAppFontSize,
} from './appFontScale';

describe('app font size', () => {
  it('starts at standard while preserving explicit small text', () => {
    expect(DEFAULT_APP_FONT_SIZE).toBe('medium');
    expect(getAppFontScale(undefined)).toBe(1.1);
    expect(getAppFontScale('small')).toBe(1);
  });

  it('accepts only the bounded preset values', () => {
    expect(APP_FONT_SIZE_OPTIONS.map(option => option.value)).toEqual(['small', 'medium', 'large']);
    expect(normalizeAppFontSize('medium')).toBe('medium');
    expect(normalizeAppFontSize('large')).toBe('large');
    expect(normalizeAppFontSize('200%')).toBe('medium');
    expect(normalizeAppFontSize(null)).toBe('medium');
  });

  it('never returns a scale outside the configured range', () => {
    const scales = APP_FONT_SIZE_OPTIONS.map(option => getAppFontScale(option.value));
    expect(Math.min(...scales)).toBe(1);
    expect(Math.max(...scales)).toBe(1.2);
  });
});
