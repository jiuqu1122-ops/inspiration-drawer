import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChatQuestionPanel } from './ChatQuestionPanel';

describe('composer clarification panel', () => {
  it('starts blank, renders distinct single, multi and typed questions, and cannot render model markup or an approval button', () => {
    const onAnswer = vi.fn(), onCancel = vi.fn();
    const html = renderToStaticMarkup(<ChatQuestionPanel card={{ conversationId: 'c', messageId: 'm', callId: 'q', questions: [
      { id: 'color', question: '颜色？', header: '外观', options: [{ label: '蓝色', description: '冷色' }] },
      { id: 'parts', question: '部件？', multiSelect: true, options: [{ label: '<img src=x>' }, { label: '支架' }] },
      { id: 'note', question: '补充说明？' },
    ] }} onAnswer={onAnswer} onCancel={onCancel} />);
    expect(html.match(/<fieldset/g)).toHaveLength(3); expect(html.match(/type="radio"/g)).toHaveLength(1);
    expect(html.match(/type="checkbox"/g)).toHaveLength(2); expect(html.match(/<textarea/g)).toHaveLength(3);
    expect(html).toContain('冷色'); expect(html).toContain('&lt;img src=x&gt;'); expect(html).not.toContain('<img');
    expect(html).toContain('后续模型调用按原规则计费');
    expect(html).toContain('<button type="submit" disabled="">仅保存回答</button>');
    expect(html).toContain('<button type="button" disabled="">回答并继续</button>');
    expect(html).not.toMatch(/checked=""|允许一次|操作确认/); expect(html).toMatch(/type="button">取消/);
    expect(onAnswer).not.toHaveBeenCalled(); expect(onCancel).not.toHaveBeenCalled();
  });
});
