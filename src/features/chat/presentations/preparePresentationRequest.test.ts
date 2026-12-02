import { describe, expect, it } from 'vitest';
import { preparePresentationFileRequest } from './preparePresentationRequest';
import type { ChatMessage, ChatToolExecutionContext } from '../model/chatTypes';
const attachment = { id: 'image-1', type: 'image' as const, path: 'C:/private/user.png', messageId: 'm', createdAt: 1 };
const context: ChatToolExecutionContext = { conversationId: 'current', messageId: 'assistant', userText: '做一份 PPT', recentMessages: [], currentUserAttachments: [attachment] };
const args = (imageAttachmentId: string | null = null) => ({ fileName: '方案.pptx', format: 'pptx', presentation: { title: '产品方案', slides: [{ title: '封面', imageAttachmentId, bullets: null }] } });
describe('presentation request binding', () => {
  it('repairs double-escaped prose breaks before fitting without unescaping code or file paths', () => {
    const technical = [
      String.raw`C:\new folder\notes.txt`, String.raw`\\server\new\notes`, String.raw`assets\notes.png`,
      String.raw`..\草稿。\n中文.txt`, 'print("first.\\nNext")', '`line。\\n• example`',
      '```js\nconst example = "first。\\n• second";\n```', String.raw`literal\\n•`,
    ].join('\n');
    const result = preparePresentationFileRequest({ ...args('image-1'), presentation: { title: '调研', slides: [{
      title: '案例', layout: 'image-right', imageAttachmentId: 'image-1',
      body: '• 第一项。\\n• 第二项。\\r\\n第三项。\n' + technical,
      imageCaption: '灯罩。\\n图片：案例方', notes: String.raw`示例。\n原样`,
    }] } }, context);
    expect(result).toMatchObject({ presentation: { slides: [{
      body: '• 第一项。\n• 第二项。\n第三项。\n' + technical,
      imageCaption: '灯罩。\n图片：案例方', notes: String.raw`示例。\n原样`,
    }] } });
  });

  it('preserves authored canvas text and its placement when template metadata repeats it', () => {
    const text = String.raw`字面示例。\n下一行`;
    const element = { kind: 'text', text, x: 17, y: 23, width: 35, height: 20, color: '#111111' };
    const result = preparePresentationFileRequest({ format: 'pptx', presentation: { title: text, slides: [
      { layout: 'canvas', title: text, body: text, elements: [element] },
    ] } }, context);
    expect(result).toMatchObject({ presentation: { slides: [{ elements: [element] }] } });
  });

  it('composes an editable research cover and keeps the original photo for case evidence', () => {
    const request = { format: 'pptx', presentation: { title: '材料调研', subtitle: '年度观察', theme: 'warm', designStyle: 'editorial',
      slides: [{ layout: 'cover', title: '材料调研', imageAttachmentId: 'image-1' },
        { layout: 'image-left', title: '边缘与接触面', body: '保留完整轮廓。', imageAttachmentId: 'image-1', notes: '案例来源' }] } };
    const render = (userText: string, designPreset?: string) => preparePresentationFileRequest({
      ...request, presentation: { ...request.presentation, designPreset },
    }, { ...context, userText });
    expect(render('做一份产品趋势调研 PPT')).toMatchObject({ presentation: { slides: [
      { layout: 'canvas', atlasTypography: true, cropMainPhoto: true, elements: expect.arrayContaining([expect.objectContaining({ text: '年度观察' })]) },
      { layout: 'canvas', cropMainPhoto: false, imageAttachmentId: 'image-1', notes: '案例来源' },
    ] } });
    for (const result of [render('做一份产品调研 PPT', 'none'), render('产品调研 PPT 沿用品牌模板'), render('做一份经营汇报')]) {
      expect(result).toMatchObject({ presentation: { slides: [{ layout: 'cover' }, { layout: 'image-left' }] } });
    }
  });

  it('keeps authored canvases, values, and dense copy on their original rendering paths', () => {
    const elements = [{ kind: 'text', text: '自定义', x: 2, y: 3, width: 60, height: 20, color: '#111111' }];
    const body = '实物观察与出处。'.repeat(130);
    const items = [{ title: '甲', value: '20 mm' }, { title: '乙', value: '30 mm' }];
    const res = preparePresentationFileRequest({ format: 'pptx', presentation: {
      title: '研究', theme: 'warm', designStyle: 'editorial', designPreset: 'material-atlas', slides: [
        { layout: 'canvas', title: '自定义', elements }, { layout: 'comparison', title: '距离', items },
        { layout: 'image-right', title: '观察', body, imageAttachmentId: 'image-1' },
      ],
    } }, context);
    expect(res).toMatchObject({ presentation: { slides: [
      { layout: 'canvas', elements }, { layout: 'comparison', items }, { layout: 'image-right', body },
    ] } });
  });

  it('keeps existing document generation unchanged', () => {
    const request = { fileName: '报告.docx', format: 'docx', content: '# Report' };
    expect(preparePresentationFileRequest(request, context)).toBe(request);
  });
  it('normalizes nullable bullets and uses only a supplied attachment ID, without sending paths', () => {
    const result = preparePresentationFileRequest(args('image-1'), context);
    expect(JSON.stringify(result)).not.toContain('C:/private');
    expect(result).toMatchObject({ format: 'pptx', presentation: { slides: [{ imageAttachmentId: 'image-1', bullets: [] }] } });
  });
  it('keeps page-level sources in speaker notes with a readable attribution on the slide', () => {
    const result = preparePresentationFileRequest({ ...args(), presentation: {title:'课题', slides:[{
      title:'证据', layout:'content',body:'第一手资料 [产品手册](https://example.org/long/manual) 可查。', notes:'原有说明',
    }]} }, context);
    expect(result).toMatchObject({presentation:{slides:[{body:'第一手资料 产品手册 可查。',notes:'原有说明\nhttps://example.org/long/manual'}]}});
  });
  it('does not invent visuals when no images are supplied', () => {
    expect(preparePresentationFileRequest(args(), { ...context, currentUserAttachments: [] })).toMatchObject({ presentation: { slides: [{ imageAttachmentId: null }] } });
  });
  it.each(['../../secret.png', 'https://example.test/image.png', 'private-other-image'])('rejects unknown image reference %s', id => {
    expect(() => preparePresentationFileRequest(args(id), context)).toThrow('图片 ID 不在当前会话');
  });
  it('permits completed generated image IDs in this conversation, not other conversations', () => {
    const message = { conversationId: 'current', attachments: [], toolCalls: [{ toolName: 'generate_image', status: 'completed', resultJson: JSON.stringify({ media: [{ id: 'generated-1', type: 'image', path: 'C:/generated/result.png' }] }) }] } as unknown as ChatMessage;
    expect(preparePresentationFileRequest(args('generated-1'), { ...context, recentMessages: [message] })).toBeDefined();
    expect(() => preparePresentationFileRequest(args('generated-1'), { ...context, recentMessages: [{ ...message, conversationId: 'other' }] })).toThrow();
  });
  it('requires real slide structure, not a renamed text outline or an unbounded deck', () => {
    expect(() => preparePresentationFileRequest({ format: 'pptx', content: '# outline' }, context)).toThrow('slides');
    expect(() => preparePresentationFileRequest({ ...args(), presentation: { title: 'deck', slides: Array(41).fill({ title: 'x' }) } }, context)).toThrow('1～40');
  });
});


describe('presentation input safety and research condensation', () => {
  it('drops malformed decorative elements instead of failing the whole PPT', () => {
    const request = preparePresentationFileRequest({
      ...args(),
      presentation: {
        title: '产品方案',
        slides: [{ title: '封面', elements: [
          { kind: 'ellipse', x: 10, y: 10, width: Number.POSITIVE_INFINITY, height: 20 },
          { kind: 'rect', x: 20, y: 20, width: 30, height: 20 },
        ] }],
      },
    }, context);
    expect(request).toMatchObject({ presentation: { slides: [{ elements: [{ kind: 'rect', width: 30 }] }] } });
  });

  it('rejects uncondensed search dumps with an actionable correction', () => {
    const dump = `${'来源：'.repeat(3)} ${'结论和网页原文 '.repeat(180)} https://a.example.test https://b.example.test`;
    expect(() => preparePresentationFileRequest({
      ...args(),
      presentation: { title: '研究', slides: [{ title: '案例', body: dump }] },
    }, context)).toThrow('未提炼的检索原文');
  });
});


describe('presentation style normalization', () => {
  it('passes author decisions through and gives omitted legacy fields an undecorated fallback', () => {
    expect(preparePresentationFileRequest({ ...args(), presentation: { title: 'deck', designStyle: 'technical style', theme: 'warm', slides: [{ title: 'x' }] } }, context))
      .toMatchObject({ presentation: { designStyle: 'technical', theme: 'warm' } });
    expect(preparePresentationFileRequest(args(), context)).toMatchObject({ presentation: { designStyle: 'custom', theme: 'light' } });
    expect(() => preparePresentationFileRequest({ ...args(), presentation: { title: 'deck', designStyle: 'blueprint-dark', slides: [{ title: 'x' }] } }, context)).toThrow('designStyle');
  });
  it('leaves a valid custom canvas composition unchanged without adding titles or decoration', () => {
    const elements = [{ kind: 'text', x: 12, y: 72, width: 60, height: 15, text: 'Custom title', fontSize: 32, color: '#FFFFFF' }, { kind: 'rect', x: 0, y: 0, width: 100, height: 12, fill: '#C85335' }];
    const result = preparePresentationFileRequest({ ...args(), presentation: { title: 'deck', designStyle: 'custom', theme: 'dark', slides: [{ layout: 'canvas', title: 'Custom title', elements }] } }, context);
    expect(result).toMatchObject({ presentation: { designStyle: 'custom', theme: 'dark', slides: [{ layout: 'canvas', title: 'Custom title', elements }] } });
  });
  it('keeps a drawn canvas subtitle once when the model also repeats it in metadata', () => {
    const elements = ['Start\nhere', 'Study detail'].map((text, i) => ({
      kind: 'text', x: 5, y: 5 + i * 20, width: 65, height: 15, text, color: '#111111',
    }));
    const result = preparePresentationFileRequest({ ...args(), presentation: { title: 'deck',
      slides: [{ layout: 'canvas', title: 'Start here', subtitle: 'Study detail', elements }] } }, context);
    const slide = (result.presentation as { slides: Record<string, unknown>[] }).slides[0];
    expect(slide).not.toHaveProperty('subtitle');
    expect(slide.elements).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'Study detail' })]));
  });
  it('renders a standard comparison with real editable photos, all captions, an editable heading and its takeaway', () => {
    const slide = { layout: 'comparison', title: 'Light and dark', subtitle: 'Same scale', takeaway: 'Compare the sides',
      items: [{ title: 'Warm white', body: 'Front view' }, { title: 'Charcoal', body: 'Rear view' }],
      canvasImages: [{ imageAttachmentId: 'image-1' }, { imageAttachmentId: 'image-2' }] };
    const ctx = { ...context, currentUserAttachments: [attachment, { ...attachment, id: 'image-2' }] };
    const result = preparePresentationFileRequest({ ...args(), presentation: { title: 'deck', slides: [slide] } }, ctx);
    const page = (result.presentation as { slides: { layout: string; canvasImages: {frame: {width: number}}[]; elements: {text: string}[] }[] }).slides[0];
    expect(page.layout).toBe('canvas');
    expect(page.canvasImages[0].frame.width).toBe(page.canvasImages[1].frame.width);
    expect(page.elements.map(e => e.text)).toEqual(['Light and dark', 'Same scale', 'Compare the sides', 'Warm white\nFront view', 'Charcoal\nRear view']);
    expect(() => preparePresentationFileRequest({ ...args(), presentation: { title: 'deck', slides: [slide] } }, context)).toThrow('原图 ID');
  });
  it('rejects an invisible title or silently discarded body in a freeform page', () => {
    const slide = { layout: 'canvas', title: 'Visible', elements: [{ kind: 'text', text: 'Other', color: '#111111', x: 5, y: 5, width: 60, height: 20 }] };
    expect(() => preparePresentationFileRequest({ ...args(), presentation: { title: 'deck', slides: [slide] } }, context)).toThrow('canvas');
    expect(() => preparePresentationFileRequest({ ...args(), presentation: { title: 'deck', slides: [{ ...slide, body: 'Do not lose me', elements: [{ ...slide.elements[0], text: 'Visible' }] }] } }, context)).toThrow('canvas');
  });
});


describe('generated visual binding', () => {
  it('does not attach an unselected historical generated image to the cover', () => {
    const message = { conversationId: 'current', attachments: [], toolCalls: [{ toolName: 'generate_image', status: 'completed', resultJson: JSON.stringify({ media: [{ id: 'generated-cover', type: 'image', path: 'C:/generated/cover.png' }] }) }] } as unknown as ChatMessage;
    const result = preparePresentationFileRequest(args(), { ...context, recentMessages: [message] });
    expect(result).toMatchObject({ presentation: { slides: [{ imageAttachmentId: null }] } });
  });
});


describe('presentation quality gate', () => {
  it('rejects duplicate continuation titles and fragment-only pages', () => {
    expect(() => preparePresentationFileRequest({
      ...args(), presentation: { title: 'deck', slides: [
        { title: '同一个结论', body: '完整内容' },
        { title: '同一个结论', body: '后半句' },
      ] },
    }, context)).toThrow('相同标题');
    expect(() => preparePresentationFileRequest({
      ...args(), presentation: { title: 'deck', slides: [
        { title: '结论', body: '完整内容' },
        { title: '新页', body: '；残句' },
      ] },
    }, context)).toThrow('残句');
  });
});
