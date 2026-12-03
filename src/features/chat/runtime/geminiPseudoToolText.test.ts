import { describe, expect, it } from 'vitest';
import { inspectGeminiPseudoToolText as inspect } from './geminiPseudoToolText';

const header = 'call:default_api:web_search';
const record = header + '{queries:[{query:"2026 上海设计周 展期"},{query:"Shanghai Design Week 官网"}]}';
const lines = (separator: string) => [
  header + ' {',
  '  queries: [',
  '    {query: "带有 }、{、冒号以及 \\"引号\\" 的检索词"},',
  "    {query:'C:\\\\docs\\\\ 与反斜线'}",
  '  ]',
  '}',
].join(separator);
const stream = (text: string, userText?: string) => inspect(text, { phase: 'stream', userText });
const final = (text: string, userText?: string) => inspect(text, { phase: 'final', userText });

describe('Gemini pseudo web_search text', () => {
  it('removes the unquoted Gemini record and preserves surrounding prose and line endings', () => {
    expect(final(record)).toEqual({ visibleText: '', detected: true, pending: false });
    const prelude = '**我先检索近期公开的设计示例。**  \r\n\r\n';
    const answer = '先确认活动日期。\r\n\r\n- 官方说明  \r\n';
    expect(final(prelude + record + '\r\n' + lines('\r\n') + '\r\n' + answer).visibleText)
      .toBe(prelude + answer);
  });

  it.each([record, lines('\n'), lines('\r\n')])('buffers every split through the prefix, query and closing delimiters', raw => {
    const before = '我先核对公开资料。\n';
    const after = '\n正文从这里继续。';
    const reply = before + raw + after;
    for (let end = 0; end <= reply.length; end++) {
      const snapshot = stream(reply.slice(0, end));
      const expected = before.slice(0, end) + after.slice(1, Math.max(1, end - before.length - raw.length));
      expect(snapshot.visibleText, 'stream offset ' + end).toBe(expected);
    }
    expect(final(reply).visibleText).toBe(before + after.slice(1));
  });

  it('distinguishes an undecided prefix, a truncated payload and a complete record', () => {
    for (const prefix of ['c', 'call:', 'call:default_api:', header, header + '  ']) {
      expect(stream(prefix)).toEqual({ visibleText: '', pending: true, detected: false });
      expect(final(prefix)).toEqual({ visibleText: prefix, pending: false, detected: false });
    }
    for (const raw of [header + '{', record.slice(0, -3)]) {
      expect(stream(raw)).toEqual({ visibleText: '', pending: true, detected: true });
      expect(final(raw)).toEqual({ visibleText: '', pending: false, detected: true });
    }
    expect(stream(record)).toEqual({ visibleText: '', pending: false, detected: true });
  });

  it('releases a disambiguated word or ordinary API description byte for byte', () => {
    for (const raw of ['callback()', 'call:default_value', header + '_docs', header + ' 是标识符。',
      '正文提到了 ' + record + '。', record + ' 是上游吐出的文本。', '请调用 web_search 搜索。',
      'call:default_api:other_tool{query:"text"}']) {
      expect(stream(raw)).toEqual({ visibleText: raw, detected: false, pending: false });
      expect(final(raw).visibleText).toBe(raw);
    }
  });

  it('recovers the next paragraph after an abandoned argument', () => {
    const answer = '暂时无法取得资料。\n\n请补充城市。';
    expect(final(header + '{queries:[{query:"上海\n' + answer).visibleText).toBe(answer);
    expect(final(header + '{queries:[\r\n' + answer).visibleText).toBe(answer);
  });

  it.each([
    ['我先检索展期。', '\n正文继续。'],
    ['让我查一下：', '请确认城市。'],
    ["I'll search for examples. ", ' Next paragraph.'],
  ])('preserves inline search narration and following prose through every split', (before, after) => {
    const reply = before + record + after;
    for (let end = 0; end <= reply.length; end++) {
      expect(stream(reply.slice(0, end)).visibleText, 'stream offset ' + end)
        .toBe(before.slice(0, end) + after.slice(0, Math.max(0, end - before.length - record.length)));
    }
    expect(final(reply).visibleText).toBe(before + after);
  });

  it.each([
    '```text\n' + record + '\n```', '~~~~\r\n' + record + '\r\n~~~~',
    '   ````md\n```\n' + record + '\n````', '    ' + record, '\t' + record,
    '`' + record + '`', '``跨行代码\n' + record + '\n结尾``', '> ' + record,
    '- 以下是原文\n  ' + record, '<pre>\n' + record + '\n</pre>',
    '**调用示例：**\n\n' + record, 'For example:\n' + record,
    '搜索语法如下：' + record, '这里是普通说明。' + record,
    '    我先检索。' + record,
  ])('preserves Markdown or an introduced literal, including during streaming', raw => {
    for (let end = 1; end <= raw.length; end++) {
      expect(stream(raw.slice(0, end)).visibleText, 'stream offset ' + end).toBe(raw.slice(0, end));
    }
    expect(final(raw)).toEqual({ visibleText: raw, detected: false, pending: false });
  });

  it('resumes filtering after the end of a Markdown example in the same message', () => {
    const example = '```md\n' + record + '\n```\n';
    expect(final(example + record + '\n可以继续了。').visibleText).toBe(example + '可以继续了。');
  });

  it.each(['这个 API 怎么用？请给我示例。', '对于这个 API，给个例子', '请原样展示 web_search 调用语法', 'Explain the default_api parameters.'])(
    'preserves even a bare record when the user asks about its API: %s', userText => {
      for (let end = 0; end <= record.length; end++) {
        expect(stream(record.slice(0, end), userText).visibleText).toBe(record.slice(0, end));
      }
      expect(final(record, userText).detected).toBe(false);
    });

  it('does not treat a search about API news as a request for call syntax', () => {
    expect(final(record, '帮我搜索 Gemini API 更新公告').detected).toBe(true);
    expect(final(record, '帮我搜索 Gemini API 更新公告，输出格式为表格').detected).toBe(true);
  });

  it('treats executable-looking arguments as inert text', () => {
    const sentinel = { writes: 0 };
    Object.assign(globalThis, { geminiPseudoTextSentinel: sentinel });
    try {
      const raw = header + '{queries:[{query:(globalThis.geminiPseudoTextSentinel.writes++)}]}';
      expect(final(raw)).toEqual({ visibleText: '', detected: true, pending: false });
      expect(sentinel.writes).toBe(0);
    } finally {
      Reflect.deleteProperty(globalThis, 'geminiPseudoTextSentinel');
    }
  });
});
