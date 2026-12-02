import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';

describe('ChatMarkdown', () => {
  it('renders common GFM content instead of exposing Markdown markers', () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown content={'## 标题\n\n1. **AI 应用**\n2. ~~旧内容~~\n\n`inline`\n\n```js\nconst ok = true;\n```'} />,
    );

    expect(html).toContain('<h2>标题</h2>');
    expect(html).toContain('<strong>AI 应用</strong>');
    expect(html).toContain('<del>旧内容</del>');
    expect(html).toContain('<ol>');
    expect(html).toContain('language-js');
    expect(html).not.toContain('**AI 应用**');
  });

  it('links saved model paths in replies, including historical inline paths and named links', () => {
    const path = 'E:/模型/Hand Demo.blend';
    const content = ['已保存 `' + path.split('/').join('\\') + '`',
      '[定位模型](<' + path + '>)', '另存为 E:/模型/Hand.step。', '~~~\n' + path + '\n~~~'].join('\n\n');
    const html = renderToStaticMarkup(<ChatMarkdown messageId="m" content={content} />);
    expect(html.match(/href="#reveal-model=/g)).toHaveLength(3);
    expect(html).toContain('定位模型</a>');
    expect(html).toContain('Hand Demo.blend</a>');
    expect(html).toContain('Hand.step</a>');
    expect(renderToStaticMarkup(<ChatMarkdown content={content} localDocument />)).not.toContain('href="#reveal-model=');
  });

  it('keeps comparison tables keyboard scrollable with semantic headers and numeric alignment', () => {
    const content = ['| 分支 | 领先 |', '| --- | ---: |', '| main | 12 |'].join('\n');
    const html = renderToStaticMarkup(<ChatMarkdown content={content} />);
    expect(html).toContain('aria-label="回复表格" tabindex="0"');
    expect(html).toContain('<th scope="col" style="text-align:right">领先</th>');
    expect(html).toContain('text-align:right">12</td>');
  });

  it('adds one Rhino preview per delivered model across historical links and paths', () => {
    const path = 'C:/工作区/GB-T-5783-threaded.3dm';
    const content = ['[打开带螺纹的 Rhino 模型](<' + path + '>)', '`' + path.split('/').join('\\') + '`',
      '~~~\nD:/example.3dm\n~~~', '[远程](https://example.com/other.3dm)'].join('\n\n');
    const render = (conversationId?: string, filePaths?: string[]) => renderToStaticMarkup(
      <ChatMarkdown messageId="m" content={content} conversationId={conversationId} filePaths={filePaths} />);
    expect(render('c').match(/class="chat-rhino-preview"/g)).toHaveLength(1);
    expect(render('c')).toContain('GB-T-5783-threaded.3dm 预览');
    expect(render('c', [path.toUpperCase()])).not.toContain('chat-rhino-preview');
    expect(render()).not.toContain('chat-rhino-preview');
  });

  it('does not execute or render raw HTML', () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown content={'安全文本<script>alert(1)</script><iframe src="https://example.com"></iframe>\n\n[危险链接](javascript:alert(1))\n\n[安全链接](https://example.com)'} />,
    );

    expect(html).toContain('安全文本');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('href="https://example.com"');
  });
});


it('offers interactive preview only on HTML fences and retains safe host rendering', () => {
  const html = renderToStaticMarkup(<ChatMarkdown messageId="m" onPreviewHtml={() => {}} content={'```html\n<button onclick="this.textContent=2">1</button>\n```\n\n```js\nalert(1)\n```'} />);
  expect(html.match(/aria-label="预览 HTML"/g)).toHaveLength(1);
  expect(html).toContain('&lt;button');
  expect(html).not.toContain('<button onclick=');
});
