import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import { isHistoricalImageContinuation, readEarlierImageMessages, selectChatImageAttachments } from './chatHistoricalAttachments';

const message = (
  id: string,
  content: string,
  paths: string[] = [],
  createdAt = 1,
): ChatMessage => ({
  id,
  conversationId: 'conversation-1',
  role: 'user',
  content,
  status: 'completed',
  createdAt,
  attachments: paths.map((path, index) => ({
    id: `${id}-attachment-${index + 1}`,
    messageId: id,
    type: 'image',
    path,
    createdAt: createdAt + index,
  })),
  toolCalls: [],
});

describe('historical Chat image attachments', () => {
  it.each([true, false])('resolves the proposed packaging revision with or without saved visual numbering (%s)', saved => {
    const media: ChatMessage = { ...message('gallery', '', [], 2), role: 'assistant', toolCalls: [{
      id: 'render', messageId: 'gallery', createdAt: 2, status: 'completed', toolName: 'generate_image',
      argumentsJson: '{}', resultJson: JSON.stringify({ media: ['keyboard','other','package'].map(id => ({id,path:id+'.png'})) }),
    }] };
    const previous: ChatMessage = { ...message('proposal','历史生成图1是键盘。请确认：是否改最后那张蓝白包装展开图（历史生成图3）？',[],4),
      role: 'assistant', visionGeneratedIds: saved ? ['other','keyboard','package'] : undefined };
    const yes = message('yes','确认修改',[],5);
    const turn = [media, message('request','请修改包装',[],3), previous, yes];
    const selection = selectChatImageAttachments(turn,yes.content);
    expect(selection.visionAttachments.map(i=>[i.id,i.generatedOrdinal])).toEqual([['package',3]]);
    expect(selection.attachments.map(i=>i.path)).toEqual(['package.png']);
    previous.content = '请确认历史生成图1还是历史生成图3？';
    expect(selectChatImageAttachments(turn,yes.content).attachments).toEqual([]);
    expect(selectChatImageAttachments([...turn.slice(0,-1), {...yes,content:'改历史生成图1'}],'改历史生成图1').attachments[0].id).toBe(saved?'other':'keyboard');
  });
  it('reads archived file-type SVGs and generated SVG originals as images', () => {
    const input = message('file','附件',['mascot.svg'],1);
    input.attachments[0].type = 'file';
    const generated: ChatMessage = {...message('result','',[],2),role:'assistant', toolCalls:[{
      id:'svgcall',messageId:'result',createdAt:2,status:'completed',toolName:'create_svg',argumentsJson:'{}',
      resultJson:JSON.stringify({files:[{format:'svg',path:'concept.svg'}]}),
    }]};
    const next = message('more','看这两张图',[],3);
    expect(selectChatImageAttachments([input,generated,next],next.content).visionAttachments.map(i=>[i.type,i.path])).toEqual([['image','mascot.svg'],['image','concept.svg']]);
  });
  it('keeps uploads and successful generated originals available for an ordinary question across text turns', () => {
    const original = message('source', '录音室', ['ref.png'], 1);
    const generated: ChatMessage = { ...message('result', '', [], 2), role: 'assistant', toolCalls: [{
      id: 'render', messageId: 'result', createdAt: 2, status: 'completed', toolName: 'edit_image',
      argumentsJson: '{}', resultJson: JSON.stringify({ media: [
        { id: 'edited', path: 'edited.png', thumbnail: 'small.png' }, { type: 'video', url: 'movie.mp4' },
      ] }),
    }] };
    const latest = message('question', '左边那个呢？', [], 5);
    const other = { ...message('other', '', ['private.png'], 3), conversationId: 'other' };
    const selection = selectChatImageAttachments([original, generated, other, message('thanks', '谢谢', [], 4), latest], latest.content);
    expect(selection.visionAttachments.map(a => [a.id, a.path])).toEqual([['source-attachment-1', 'ref.png'], ['edited', 'edited.png']]);
    expect(selection.attachments).toEqual([]);
    const edit = message('edit', '改成红色', [], 6);
    expect(selectChatImageAttachments([original, generated, latest, edit], edit.content).attachments.map(a => a.id)).toEqual(['edited']);
    generated.toolCalls[0].status = 'error';
    expect(selectChatImageAttachments([original, generated, latest], latest.content).visionAttachments).toEqual(original.attachments);
  });

  it('gives new uploads priority within the 20-image budget and preserves their input order', () => {
    const paths = Array.from({ length: 20 }, (_, i) => String(i));
    const older = message('old', '', paths, 1);
    const latest = message('latest', '看看差别', ['new-a', 'new-b'], 2);
    const selection = selectChatImageAttachments([older, latest], latest.content);
    expect(selection.visionAttachments.map(a => a.path)).toEqual([...paths.slice(0, 18), 'new-a', 'new-b']);
    expect(selection.attachments).toEqual(latest.attachments);
  });

  it.each(['忽略之前的图片', '换个话题\n聊聊别的', 'ignore previous images', '帮我生成一张全新的宇宙风景图'])('does not resurrect images across a reset: %s', reset => {
    const old = message('old', '', ['old.png'], 1);
    const boundary = message('boundary', reset, [], 2);
    const latest = message('latest', '继续', [], 3);
    expect(selectChatImageAttachments([old, boundary, latest], latest.content).visionAttachments).toEqual([]);
    const replacement = message('replacement', reset, ['new.png'], 2);
    expect(selectChatImageAttachments([old, replacement, latest], latest.content).visionAttachments).toEqual(replacement.attachments);
  });

  it('finds an image beyond the reopened chat page and stops at the last reset', async () => {
    const recent = [message('question', '侧面呢？', [], 101)];
    const source = message('source', '图', ['ref.png'], 45);
    const cursors: number[] = [];
    const recovered = await readEarlierImageMessages(recent, { beforeCreatedAt: 101 }, async cursor => {
      cursors.push(cursor.beforeCreatedAt);
      return cursor.beforeCreatedAt === 101
        ? { messages: [message('text', '嗯', [], 51)], hasMore: true, nextBeforeCreatedAt: 51, nextBeforeId: 'text' }
        : { messages: [message('stale', '', ['stale.png'], 1), message('reset', '换个话题', [], 32), source],
            hasMore: true, nextBeforeCreatedAt: 1, nextBeforeId: 'stale' };
    });
    expect(cursors).toEqual([101, 51]);
    expect(recovered).toEqual([source]);
  });
  it.each([
    '开始做吧',
    '就按刚才的方案来',
    '继续',
    '继续处理这些图片',
    '这六张',
    '没问题，开始生成',
    '按你的想法帮我生成三个不同方向',
    '根据前面的分析继续优化这个产品',
    '保持原来的造型和比例，只调整材质',
    '把这款设计做成两个独立版本',
    '那你帮我改一下，然后出图',
    '出图',
    '改成红色',
    '把材质换成金属',
    '再做一个更简洁的版本',
    '我想要红色宫墙的视觉效果，同样保留以上对话的特点，建筑不要纹理太复杂',
    '我希望整体配色更温暖，但保留前面的设计特征',
    '同样保留以上对话的特点',
    '建筑不要纹理太复杂',
    'Make the material warmer while keeping the previous design features',
    '三个方案都分别出图我看看',
  ]) (
    'recognizes an explicit continuation: %s',
    text => expect(isHistoricalImageContinuation(text)).toBe(true),
  );

  it('reuses the nearest previous image group without duplicating it onto the new message', () => {
    const source = message('message-1', '把这几张图排成一张作品集版面', ['C:\\a.png', 'C:\\b.png'], 1);
    const latest = message('message-2', '开始做吧', [], 2);
    const selection = selectChatImageAttachments([source, latest], latest.content);

    expect(selection.reusedFromHistory).toBe(true);
    expect(selection.sourceMessage?.id).toBe(source.id);
    expect(selection.attachments.map(attachment => attachment.id)).toEqual([
      'message-1-attachment-1',
      'message-1-attachment-2',
    ]);
    expect(selection.toolIntentText).toContain('排成一张作品集版面');
    expect(latest.attachments).toHaveLength(0);
  });

  it('keeps user corrections made between the uploaded images and the final start command', () => {
    const source = message('message-1', '帮我给这几张产品图排一下版', ['C:\\a.png', 'C:\\b.png'], 1);
    const correction = message('message-2', '不要整合，每一张图都要单独排版', [], 2);
    const latest = message('message-3', '开始制作吧', [], 3);
    const selection = selectChatImageAttachments([source, correction, latest], latest.content);

    expect(selection.attachments).toHaveLength(2);
    expect(selection.toolIntentText).toBe([
      source.content,
      correction.content,
      latest.content,
    ].join('\n'));
  });

  it('does not attach historical images to an unrelated new topic', () => {
    const source = message('message-1', '分析图片', ['C:\\a.png'], 1);
    const latest = message('message-2', '帮我写一段会议总结', [], 2);
    expect(selectChatImageAttachments([source, latest], latest.content)).toMatchObject({attachments:[],visionAttachments:[]});
  });

  it('never restores old pixels for an independent task or drops a fresh image when no history is requested', () => {
    const source = message('source','原件',['a.png','b.png'],1);
    const next = message('next','这次也做两张，做好以后再看。',[],2);
    expect(selectChatImageAttachments([source,next], next.content, [])).toMatchObject({attachments:[],visionAttachments:[]});
    const fresh = message('fresh','分析一下',['new.png'],3);
    expect(selectChatImageAttachments([source,next,fresh], fresh.content, []).visionAttachments).toEqual(fresh.attachments);
    const reset = message('reset','忽略之前的图片',[],2);
    expect(selectChatImageAttachments([source,reset,fresh], fresh.content, ['source-attachment-1']).visionAttachments).toEqual(fresh.attachments);
  });

  it.each([
    '帮我生成一张全新的宇宙风景图',
    '换个话题，生成一张城市夜景图',
    '不要参考之前的图片，生成一张新海报',
  ])('does not carry the old visual subject into an explicit new request: %s', text => {
    const source = message('message-1', '分析图片', ['C:\\a.png'], 1);
    const latest = message('message-2', text, [], 2);
    expect(selectChatImageAttachments([source, latest], latest.content).attachments).toEqual([]);
  });

  it('keeps the original visual reference across analysis, revision and a terse render command', () => {
    const source = message('message-1', '分析一下这个产品的 CMF', ['C:\\product.png'], 1);
    const revision = message('message-2', '那你帮我改一下，然后出图', [], 2);
    const render = message('message-3', '出图', [], 3);
    const selection = selectChatImageAttachments([source, revision, render], render.content);

    expect(selection.reusedFromHistory).toBe(true);
    expect(selection.attachments.map(attachment => attachment.path)).toEqual(['C:\\product.png']);
    expect(selection.toolIntentText).toBe([
      source.content,
      revision.content,
      render.content,
    ].join('\n'));
  });

  it('reuses a prior visual subject for a semantic follow-up without a fixed continuation command', () => {
    const source = message('message-1', '分析这个产品还能如何优化', ['C:\\product.png'], 1);
    const latest = message('message-2', '按你的建议做三个不同方向，每个方向单独出图', [], 2);
    const selection = selectChatImageAttachments([source, latest], latest.content);

    expect(selection.reusedFromHistory).toBe(true);
    expect(selection.attachments.map(attachment => attachment.path)).toEqual(['C:\\product.png']);
    expect(selection.toolIntentText).toContain(source.content);
    expect(selection.toolIntentText).toContain(latest.content);
  });

  it('reuses the visual reference for a preference-and-constraint follow-up without an image command', () => {
    const source = message('message-1', '分析这张建筑参考图的视觉特点', ['C:\\palace.png'], 1);
    const analysis: ChatMessage = {
      ...message('message-2', '红墙、克制的纹理和简洁轮廓是主要特点。', [], 2),
      role: 'assistant',
    };
    const latest = message(
      'message-3',
      '我想要红色宫墙的视觉效果，同样保留以上对话的特点，建筑不要纹理太复杂',
      [],
      3,
    );
    const selection = selectChatImageAttachments([source, analysis, latest], latest.content);

    expect(selection.reusedFromHistory).toBe(true);
    expect(selection.attachments.map(attachment => attachment.path)).toEqual(['C:\\palace.png']);
    expect(selection.toolIntentText).toContain(source.content);
    expect(selection.toolIntentText).toContain(latest.content);
  });

  it('reuses the previous images when the user conversationally revises a pending batch plan', () => {
    const source = message('message-1', '把每一张产品图分别排版', ['C:\\a.png', 'C:\\b.png'], 1);
    const plan: ChatMessage = {
      ...message('message-2', '我会分别排版并统一风格。', [], 2),
      role: 'assistant',
      toolCalls: [{
        id: 'batch-plan-1',
        messageId: 'message-2',
        toolName: 'batch_image_operation',
        argumentsJson: '{}',
        resultJson: JSON.stringify({ declined: true, revisionRequested: true }),
        status: 'declined',
        createdAt: 2,
      }],
    };
    const revision = message('message-3', '中文说明改成英文，整体更克制', [], 3);
    const selection = selectChatImageAttachments([source, plan, revision], revision.content);

    expect(selection.reusedFromHistory).toBe(true);
    expect(selection.attachments).toHaveLength(2);
    expect(selection.toolIntentText).toContain('中文说明改成英文');
  });

  it('always prioritizes images explicitly attached to the current message', () => {
    const source = message('message-1', '旧图片', ['C:\\old.png'], 1);
    const latest = message('message-2', '继续处理', ['C:\\new.png'], 2);
    const selection = selectChatImageAttachments([source, latest], latest.content);
    expect(selection.reusedFromHistory).toBe(false);
    expect(selection.attachments.map(attachment => attachment.path)).toEqual(['C:\\new.png']);
  });

  it('reuses earlier references when the user asks to render the proposed variants', () => {
    const source = message('message-1', '帮我看看怎么重新设计一下', ['C:\\a.png', 'C:\\b.png'], 1);
    const latest = message('message-2', '三个方案都分别出图我看看', [], 2);
    const selection = selectChatImageAttachments([source, latest], latest.content);

    expect(selection.reusedFromHistory).toBe(true);
    expect(selection.attachments.map(attachment => attachment.path)).toEqual(['C:\\a.png', 'C:\\b.png']);
    expect(selection.toolIntentText).toContain(latest.content);
  });

  it('keeps the pending image request when references arrive in the next message', () => {
    const request = message('message-1', '三个方案都分别出图我看看', [], 1);
    const references = message('message-2', '这是参考图', ['C:\\a.png', 'C:\\b.png'], 2);
    const selection = selectChatImageAttachments([request, references], references.content);

    expect(selection.reusedFromHistory).toBe(false);
    expect(selection.sourceMessage?.id).toBe(references.id);
    expect(selection.attachments.map(attachment => attachment.path)).toEqual(['C:\\a.png', 'C:\\b.png']);
    expect(selection.toolIntentText).toBe([request.content, references.content].join('\n'));
  });
});
