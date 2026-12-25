import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';
import { replyPathFromLink } from './chatModelFileLinks';

describe('ChatMarkdown', () => {
  const fence = (code: string, lang = 'svg') => '~~~' + lang + '\n' + code + '\n~~~';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900"><defs><linearGradient id="sky"/></defs><path fill="url(#sky)" d="M0 0h10v10z"/></svg>';
  it('defaults standalone SVG fences to isolated images with independent view controls and original code copy', () => {
    const html = renderToStaticMarkup(<ChatMarkdown content={[fence(svg), fence('<svg><rect/></svg>', 'XML')].join('\n\n')} />);
    expect(html.match(/aria-label="SVG 显示方式"/g)).toHaveLength(2);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(2);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(2);
    expect(html.match(/aria-label="复制代码"/g)).toHaveLength(2);
    expect(html.match(/aria-label="放大预览 SVG"/g)).toHaveLength(2);
    expect(html).toContain('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
    expect(html).not.toContain('<linearGradient');
    expect(html).not.toContain('<pre>');
  });
  it.each(['<svg><circle/>', '<svg onload="bad()"></svg>', '<svg><script/></svg>',
    '<svg><path fill="url(https://example.test/foo)"/></svg>', '<svg>' + 'a'.repeat(500_000) + '</svg>',
    '<svg>\uD800</svg>', '<div><svg></svg></div>'])('keeps unsafe or incomplete SVG as copyable code (%#)', code => {
    const html = renderToStaticMarkup(<ChatMarkdown content={fence(code)} />);
    expect(html).toContain('<pre>');
    expect(html).toContain('复制代码');
    expect(html).not.toContain('data:image/svg+xml');
  });
  it.each([
    ['<svg><use href="https://example.test/shape.svg#x"/></svg>', '请检查图内引用'],
    ['<svg><script/></svg>', '预览不支持的内容'],
    ['<svg>' + '图'.repeat(170_000) + '</svg>', '超过 500 KB'],
  ])('explains why a completed SVG is code-only (%#)', (code, reason) => {
    const html = renderToStaticMarkup(<ChatMarkdown content={fence(code)} />);
    expect(html).toContain(reason);
    expect(html).toContain('复制代码');
    expect(html).not.toContain('data:image/svg+xml');
  });
  it('leaves HTML preview and non-SVG code rendering unchanged', () => {
    const html = renderToStaticMarkup(<ChatMarkdown content={[fence(svg, 'html'), fence(svg, 'js')].join('\n\n')} onPreviewHtml={() => {}} />);
    expect(html).toContain('预览 HTML');
    expect(html.match(/<pre>/g)).toHaveLength(2);
    expect(html).not.toContain('SVG 显示方式');
  });

  it('keeps the Windows directory separator before punctuation in model links, references and prose', () => {
    const path = 'E:\\projects\\.builds\\生成结果 局部验收\\chat\\office\\scope\\artifact-abc\\id\\文件.3dm';
    const content = ['[模型](<' + path + '>)', '另存为 ' + path + '。', '[参考][model]', '[model]: <' + path + '>'].join('\n\n');
    const render = (withReceipt: boolean) => renderToStaticMarkup(
      <ChatMarkdown content={content} messageId="m" conversationId="c"
        files={withReceipt ? [{ name: '文件.3dm', path }] : undefined} filePaths={withReceipt ? [path] : []} />);
    for (const withReceipt of [true, false]) {
      const html = render(withReceipt);
      expect(Array.from(html.matchAll(/href="([^"]+)"/g), m => replyPathFromLink(m[1])))
        .toEqual(Array(3).fill({ path, model: true }));
      expect(html.match(/class="chat-rhino-preview"/g) ?? []).toHaveLength(withReceipt ? 0 : 1);
    }
  });

  it('resolves image and non-model file paths while keeping Markdown escapes outside Windows paths', () => {
    const image = 'D:\\.work\\_art\\screen.png';
    const sourcePath = 'D:\\.work\\(old)\\report.txt';
    const file = { name: 'report.txt', path: 'E:\\copies\\report.txt', sourcePath };
    const content = ['![画面](<' + image + '>)', '[报告](<' + sourcePath + '>)',
      '[双斜线](C:\\\\folder\\\\.config\\\\report.txt)', '[网页](https://example.org/a\\.b)',
      '\\*普通文字\\*', '[越界](<C:\\work\\..\\file.3dm>)', '~~~\n' + image + '\n~~~'].join('\n\n');
    const html = renderToStaticMarkup(<ChatMarkdown content={content} messageId="m" conversationId="c" files={[file]} />);
    expect(Array.from(html.matchAll(/href="(#reveal-[^"]+)"/g), m => replyPathFromLink(m[1])?.path))
      .toEqual([image, file.path, 'C:\\folder\\.config\\report.txt']);
    expect(html).toContain('href="https://example.org/a.b"');
    expect(html).toContain('*普通文字*');
    expect(html).toContain('<code class="chat-markdown__code">' + image);
  });

  it('keeps paired Markdown escapes in a Windows filename distinct from a directory starting with a parenthesis', () => {
    const content = '[零件](C:\\work\\.drafts\\part\\(v2\\).3dm) [备份](<C:\\work\\(old)\\part.3dm>)';
    const html = renderToStaticMarkup(<ChatMarkdown content={content} messageId="m" conversationId="c" />);
    expect(Array.from(html.matchAll(/href="(#reveal-model=[^"]+)"/g), m => replyPathFromLink(m[1])?.path))
      .toEqual(['C:\\work\\.drafts\\part(v2).3dm', 'C:\\work\\(old)\\part.3dm']);
  });

  it('does not carry path handling over to escaped prose or remote URLs', () => {
    const content = '保存到 C:\\out\\.data\\模型.3dm 后查看 \\_说明\\_。\\[注\\] [远程](https://example.org/a\\.b)';
    const html = renderToStaticMarkup(<ChatMarkdown content={content} messageId="m" conversationId="c" />);
    expect(html).toContain('后查看 _说明_。[注]');
    expect(html).toContain('href="https://example.org/a.b"');
  });

  it('routes Windows inline screenshots through scoped file receipts only for completed replies', () => {
    const content = '![运行效果](<C:\\Users\\Me\\项目 A\\preview.png>)';
    const html = renderToStaticMarkup(<ChatMarkdown messageId="m" conversationId="c" content={content} />);
    expect(html).toContain('chat-reply-image');
    expect(html).toContain('#reveal-file=');
    expect(html).not.toContain('<img');
    for (const other of [
      <ChatMarkdown key="1" content={content} messageId="m" />,
      <ChatMarkdown key="2" content={content} messageId="m" conversationId="c" localDocument />,
      <ChatMarkdown key="3" content="![界面](file://host/share/file.png)" messageId="m" conversationId="c" />,
    ]) expect(renderToStaticMarkup(other)).not.toMatch(/chat-reply-image|<img/);
  });
  it('opens source, file, relative and image-form HTML links through the delivered artifact', () => {
    const file = { id: 'f', path: 'D:/delivery/robot A.html', sourcePath: 'C:/private/out/robot A.html', name: 'robot A.html', format: 'html' };
    const content = ['![交互预览](<C:/private/out/robot A.html>)', '[打开](/D:/delivery/robot%20A.html)',
      '[相对](./out/robot%20A.html)', '[名称](robot%20A.html)', '[虚拟](sandbox:/mnt/data/robot%20A.html)'].join('\n\n');
    const html = renderToStaticMarkup(<ChatMarkdown content={content} messageId="m" conversationId="c"
      files={[file]} onPreviewHtml={() => {}} htmlArtifacts={[{ id: 'a', messageId: 'm', name: file.name, file,
        nativeCallId: 'call', source: '', streaming: false }]} />);
    expect(html.match(/预览 HTML · D:\/delivery\/robot A.html/g)).toHaveLength(5);
    expect(html).not.toContain('chat-reply-image');
    expect(html).not.toContain('C:/private');
  });

  it('links only an unambiguous safe receipt and leaves unrelated absolute names alone', () => {
    const files = ['A','B'].map(id => ({ id, path: 'D:/delivery/' + id + '/out.zip',
      sourcePath: 'C:/work/' + id + '/out.zip', name: 'out.zip', format: 'zip' }));
    const content = ['[A](A/out.zip)', '[B](C:/work/B/out.zip)', '[other](C:/other/out.zip)',
      '[name](out.zip)', '[sandbox](sandbox:/mnt/data/out.zip)', '[traverse](../A/out.zip)',
      '[bad](sandbox:/mnt/data/%2e%2e/A/out.zip)', '[network](file://host/A/out.zip)'].join('\n\n');
    const html = renderToStaticMarkup(<ChatMarkdown messageId="m" conversationId="c" files={files} content={content} />);
    expect(Array.from(html.matchAll(/href="([^"]+)"/g), m => replyPathFromLink(m[1])?.path))
      .toEqual([files[0].path, files[1].path, 'C:/other/out.zip']);
  });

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

  it('turns historical file and folder paths into scoped reveal links without relying on a present receipt', () => {
    const paths = ['C:\\Users\\Me\\Desktop\\矢量绘图.exe', 'C:\\Users\\Me\\Sketch Studio\\Editor.cs',
      '%LOCALAPPDATA%\\Sketch Studio', './src/report.ts'];
    const named = ['[导出报告](/C:/Work/报告%20v1.pdf)', '[源码](<D:/Sketch Studio>)', '[文档](file:///C:/Work/readme.txt)'];
    const content = [...paths.map(path => '\x60' + path + '\x60'), ...named,
      '图表在 D:/My Work/年报.png。请看 E:\\Reports\\chart.csv 和 C:/Work/lib.ts:28:4。'].join('\n\n');
    const html = renderToStaticMarkup(<ChatMarkdown messageId="m" conversationId="c" content={content} />);
    const links = Array.from(html.matchAll(/href="([^"]+)"/g), m => replyPathFromLink(m[1])?.path);
    expect(links).toEqual([...paths, 'C:/Work/报告 v1.pdf', 'D:/Sketch Studio', 'C:/Work/readme.txt',
      'D:/My Work/年报.png', 'E:\\Reports\\chart.csv', 'C:/Work/lib.ts']);
    expect(html).toContain('导出报告</a>');
    expect(html).toContain('矢量绘图.exe</a>');
    expect(html.match(/class="chat-reply-file-link"/g)).toHaveLength(links.length);
    expect(html).toContain('在文件夹中定位 · %LOCALAPPDATA%\\Sketch Studio');
    expect(renderToStaticMarkup(<ChatMarkdown messageId="m" conversationId="c" localDocument content={content} />))
      .not.toContain('#reveal-');
    expect(renderToStaticMarkup(<ChatMarkdown messageId="m" content={content} />)).not.toContain('#reveal-file=');
  });

  it('leaves samples, unsupported paths and external links outside the file action', () => {
    const samples = ['C:/tmp/../outside.txt', 'D:/tmp/AUX.txt', 'C:/tmp/draft.txt:stream',
      '\\\\server\\public\\test.exe', '\\\\?\\C:\\temp\\foo', '%SECRET%\\x', 'dotnet C:/app.dll', 'Ctrl + A'];
    const content = [...samples.map(value => '\x60' + value + '\x60'), '~~~ps1\nD:/test.ps1\n~~~',
      '[外部](https://example.org/C:/tool.exe)', '[危险](javascript:alert(1))',
      '[跳转](file://server/share/test.txt)', '[越界](/C:/Users/%2E%2E/other.txt)',
      '[不可伪造](#reveal-model=C%3A%2Ftool.exe)', '[非法](#reveal-file=%2F%2Fserver%2Ffoo.txt)'].join('\n\n');
    const html = renderToStaticMarkup(<ChatMarkdown messageId="m" conversationId="c" content={content} />);
    expect(html).not.toContain('href="#reveal-');
    expect(html).toContain('href="https://example.org/C:/tool.exe"');
    expect(html).toContain('D:/test.ps1');
    expect(html).toContain('Ctrl + A');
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
