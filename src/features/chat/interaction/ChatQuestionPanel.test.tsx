import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChatQuestionPanel } from './ChatQuestionPanel';

describe('composer clarification panel', () => {
  it('shows only a matching local candidate thumbnail when the model chooses to ask', () => {
    const html = renderToStaticMarkup(<ChatQuestionPanel card={{
      conversationId: 'c', messageId: 'm', callId: 'ask', expiresAt: Date.now() + 5000,
      imageOptions: [{ id: 'output-b', messageId: 'result', type: 'image', path: 'asset://local/full.png',
        thumbnailPath: 'asset://local/thumb.png', createdAt: 1 }],
      questions: [{ id: 'which', question: '继续哪一版？', options: [
        { label: '蓝色杯盖', description: 'output-b' }, { label: '其他', description: 'https://untrusted.example/image.png' },
      ] }],
    }} onAnswer={vi.fn()} onSkip={vi.fn()} onCancel={vi.fn()} />);
    expect(html).toContain('src="asset://local/thumb.png"');
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).not.toContain('full.png');
    expect(html).not.toContain('output-b');
  });
  it('starts blank, renders distinct single, multi and typed questions, and cannot render model markup or an approval button', () => {
    const onAnswer = vi.fn(), onCancel = vi.fn();
    const expiresAt = new Date(2026, 11, 18, 15, 5, 12).getTime();
    const html = renderToStaticMarkup(<ChatQuestionPanel card={{ conversationId: 'c', messageId: 'm', callId: 'q', expiresAt, questions: [
      { id: 'color', question: '颜色？', header: '外观', options: [{ label: '蓝色', description: '冷色' }] },
      { id: 'parts', question: '部件？', multiSelect: true, options: [{ label: '<img src=x>' }, { label: '支架' }] },
      { id: 'note', question: '补充说明？' },
    ] }} onAnswer={onAnswer} onCancel={onCancel} onSkip={vi.fn()} />);
    expect(html.match(/<fieldset/g)).toHaveLength(3); expect(html.match(/type="radio"/g)).toHaveLength(1);
    expect(html.match(/type="checkbox"/g)).toHaveLength(2); expect(html.match(/<textarea/g)).toHaveLength(3);
    expect(html).toContain('冷色'); expect(html).toContain('&lt;img src=x&gt;'); expect(html).not.toContain('<img');
    expect(html.match(/chat-question__number/g)).toHaveLength(3);
    expect(html).toContain('或自行撰写回复');
    expect(html).toContain('15:05:12');
    expect(html).toContain('超时或切换会话会停止本轮');
    expect(html).toContain('aria-label="关闭并取消"');
    expect(html).toContain('>跳过</button>');
    expect(html).toContain('<button type="submit" title="回答并继续" disabled="">发送</button>');
    expect(html).not.toMatch(/checked=""|允许一次|操作确认/);
    expect(onAnswer).not.toHaveBeenCalled(); expect(onCancel).not.toHaveBeenCalled();
  });
});
