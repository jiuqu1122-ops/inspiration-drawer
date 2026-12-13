import { describe, expect, it } from 'vitest';
import { createBlenderReviewBudget } from './chatBlender';

const image = (id: string, name = 'side.png') => ({ id: id + ':blender:0', name, imageData: 'image' });

describe('Blender visual feedback', () => {
  it('tracks delivered render IDs, not filenames, requests or unsuccessful lookups', () => {
    const budget = createBlenderReviewBudget();
    expect(() => budget.select([])).toThrow('没有找到');
    const first = image('first'), next = image('revised');
    expect(budget.select([first])).toEqual({ selected: [first], remainingImages: 7 });
    expect(() => budget.select([first])).toThrow('本轮已查看');
    expect(budget.select([first, next])).toEqual({ selected: [next], remainingImages: 6 });
    expect(createBlenderReviewBudget().select([first]).remainingImages).toBe(7);
  });

  it('counts shared observations and returns only the final available view', () => {
    const budget = createBlenderReviewBudget();
    budget.count(['screenshot']);
    for (let i = 0; i < 6; i++) expect(budget.select([image(String(i))]).remainingImages).toBe(6 - i);
    const side = image('final'), top = image('top', 'top.png');
    expect(budget.select([side, top])).toEqual({ selected: [side], remainingImages: 0 });
    expect(() => budget.select([top])).toThrow('额度不足');
  });

  it('skips images that cannot fit the shared byte budget without consuming slots', () => {
    const budget = createBlenderReviewBudget();
    budget.count(['a'.repeat(3_000_000), 'b'.repeat(3_000_000), 'c'.repeat(1_999_995)]);
    const tooLarge = { ...image('large'), imageData: 'longer' };
    expect(() => budget.select([tooLarge])).toThrow('额度不足');
    const small = image('fits');
    expect(budget.select([tooLarge, small])).toEqual({ selected: [small], remainingImages: 4 });
  });
});
