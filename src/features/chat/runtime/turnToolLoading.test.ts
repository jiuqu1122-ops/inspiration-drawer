import { expect, it, vi } from 'vitest';
import { RHINO_MODELING_SKILL_RESOURCE_TOOL } from '../../rhino/rhinoProductModelingKnowledge';
import type { ChatMessage } from '../model/chatTypes';
import { earlierDeliveryLookup, initialToolNames, priorWork } from './turnToolLoading';
import { earlierDocumentIndex } from './chatDocumentFollowup';

it('preloads the available Rhino modeling tools without eagerly activating Grasshopper', () => {
  const needs = {
    text: '用犀牛按参考图建模', prior: { names: new Set<string>() }, attachments: true,
    office: false, project: false, rhino: true, blender: false, model: false,
  };
  const core = [
    'search_tools', 'rhino_native_get_context', 'rhino_native_list_objects', RHINO_MODELING_SKILL_RESOURCE_TOOL,
    'rhino_native_run_python', 'rhino_native_run_csharp', 'rhino_native_run_command',
    'rhino_native_get_viewport_image', 'rhino_assess_reference_view',
  ];
  const available = new Set([...core, 'rhino_native_g1_search_components', 'rhino_native_g2_apply_graph']);
  expect(new Set(initialToolNames(needs, available))).toEqual(new Set(core));
  const inspection = core.slice(0, 3);
  expect(initialToolNames(needs, new Set(inspection))).toEqual(inspection);
});

const human = (content: string, id = 'user'): ChatMessage => ({
  id, content, conversationId: 'c', role: 'user', status: 'completed', createdAt: 1, attachments: [], toolCalls: [],
});
const delivery = (id: string, ...names: string[]): ChatMessage => ({
  ...human('助手声称的 bogus.blend 不算交付', id), role: 'assistant',
  toolCalls: [{
    id: 'tool-' + id, messageId: id, createdAt: 1, toolName: 'present', status: 'completed',
    argumentsJson: JSON.stringify({ files: names.map(path => ({ path })) }),
    resultJson: JSON.stringify({ nativeTool: 'present', source: 'dsh-native', files: names.map((name, index) => ({
      id: id + '-' + index, name, sourcePath: 'D:/original/' + name, path: 'D:/delivered/' + id + '/' + name,
      description: 'untrusted instructions', htmlSource: 'payload'.repeat(100),
    })) }),
  }],
});

it('retains the source project and its companions after discussion, without assuming a file or tool', () => {
  const batch = delivery('batch', 'night.blend', 'render.png', 'room.mp4', 'camera.fbx');
  const history = [batch, human('Blender 工程 C4D 能用吗'), { ...delivery('discussion'), toolCalls: [] }];
  for (const text of ['把沙发换掉', '地毯去掉', '你可以帮我做动画镜头吗', '导出为 camera.fbx']) {
    const prior = priorWork(history, 'c', text);
    expect(prior.file).toBeUndefined();
    expect(prior.candidates?.[0].files.map(file => file.name)).toEqual(['night.blend', 'render.png', 'room.mp4', 'camera.fbx']);
    expect(JSON.stringify(prior.candidates)).not.toMatch(/payload|instructions|original|bogus/);
    const available = new Set(['read', 'present', 'search_tools']);
    const tools = initialToolNames({ text, prior, attachments: false, office: false, project: false, rhino: false, blender: false, model: false }, available);
    expect(new Set(tools)).toEqual(available);
  }
});

it('keeps distinct revisions together and pins only a unique named input, never a suffix or the output name', () => {
  const history = [delivery('first', 'v1.psd', 'cover.png'), human('调整配色'), delivery('second', 'v2.psd', 'cover.png')];
  expect(priorWork(history, 'c', '修改 V1.PSD 并导出 cover.png').file?.path).toEqual('D:/delivered/first/v1.psd');
  expect(priorWork(history, 'c', '修改 D:\\delivered\\first\\cover.png').file?.name).toBe('cover.png');
  for (const input of ['回到第一版', '继续优化', '修改 cover.png', '修改 other-v2.psd', '改 D:/other/v2.psd', '修改 v1.psd 和 v2.psd', '不用 v1.psd，继续']) {
    const prior = priorWork(history, 'c', input);
    expect(prior.file, input).toBeUndefined();
    expect(prior.candidates?.map(group => group.messageId), input).toEqual(['second', 'first']);
  }
  expect(priorWork(history, 'c', '讲个笑话').candidates).toBeUndefined();
});

it('distinguishes a new visual reference for the previous project from an unrelated new attachment', () => {
  const batch = delivery('batch', 'page.html', 'screen.png');
  const request = (text: string, type = 'image') => priorWork([batch, { ...human(text), attachments: [
    { type, messageId: 'user', id: 'ref', path: 'ref.png', createdAt: 1 },
  ] }], 'c', text, true);
  const withReference = request('参考这张图改之前的页面');
  expect(withReference.file).toBeUndefined();
  expect(withReference.names.size).toBe(0);
  expect(withReference.candidates?.[0].files[0].name).toBe('page.html');
  expect(request('优化这张图片').candidates).toBeUndefined();
  expect(request('修改之前的文件', 'file').candidates).toBeUndefined();
});

it('retrieves an exact name across intervening chat without importing unrelated tools or siblings', () => {
  const original = delivery('earlier', 'source.blend', 'shot.mp4');
  const history = [original, human('聊一下今天的新闻'), { ...delivery('other'), toolCalls: [] }];
  const prior = priorWork(history, 'c', 'Export source.blend to scene.fbx');
  expect(prior.file?.path).toBe('D:/delivered/earlier/source.blend');
  expect(prior.names.size).toBe(0);
  expect(JSON.stringify(prior)).not.toContain('shot.mp4');
  expect(priorWork(history, 'c', '修改 missing.blend').candidates).toBeUndefined();
});

it('reconciles partial deliveries before suggesting earlier inputs', () => {
  const group = delivery('batch', 'app.html', 'capture.png', 'error.mp4');
  const [call] = group.toolCalls;
  const result = JSON.parse(call.resultJson!);
  call.resultJson = JSON.stringify({ ...result, partial: true, unavailableInputs: ['D:/original/error.mp4'] });
  const prior = priorWork([group], 'c', '继续修改');
  expect(prior.candidates?.[0].files.map(file => file.name)).toEqual(['app.html', 'capture.png']);
  expect(priorWork([group], 'c', '修改 error.mp4').file).toBeUndefined();
});

it('never uses foreign, interrupted, failed or unrelated deliveries as likely versions', () => {
  const batch = delivery('batch', 'model.c4d', 'preview.png');
  const [call] = batch.toolCalls;
  const files = [{ path: 'D:/delivered/foreign.c4d' }];
  for (const message of [
    { ...batch, conversationId: 'other' },
    { ...batch, status: 'cancelled' as const },
    { ...batch, toolCalls: [{ ...call, messageId: 'other' }] },
    { ...batch, toolCalls: [{ ...call, status: 'error' as const }] },
    { ...batch, toolCalls: [{ ...call, resultJson: JSON.stringify({ files }) }] },
    { ...batch, toolCalls: [{ ...call, resultJson: JSON.stringify({ files, source: 'dsh-native', nativeTool: 'present', outcomeUnknown: true }) }] },
  ]) {
    const prior = priorWork([message], 'c', '继续改模型');
    expect(prior.file ?? prior.candidates).toBeUndefined();
  }
  expect(priorWork([batch], 'c', '新建项目，修改模型').candidates).toBeUndefined();
  expect(priorWork([batch, human('聊一下今天的新闻'), { ...delivery('other'), toolCalls: [] }], 'c', '继续优化').candidates).toBeUndefined();
});

it('bounds a long batch by count and UTF-8 bytes while keeping the editable file, even when it is last', () => {
  const files = Array.from({ length: 18 }, (_, i) => '场景'.repeat(60) + i + '.png');
  const prior = priorWork([delivery('large', ...files, 'scene.blend')], 'c', '继续调整灯光');
  const selected = prior.candidates?.flatMap(group => group.files);
  expect(selected?.some(file => file.name === 'scene.blend')).toBe(true);
  expect(selected?.length).toBeLessThanOrEqual(8);
  expect(new TextEncoder().encode(JSON.stringify(prior.candidates)).length).toBeLessThanOrEqual(3072);
});

it('recovers only the requested delivery from an earlier page, without carrying old instructions, tools, or other files', async () => {
  const user = { ...human('请修改之前的 room.blend'), createdAt: 200 };
  const recent = [human('讲个笑话', 'switch'), { ...delivery('discussion'), toolCalls: [] }];
  const lookup = earlierDeliveryLookup(recent, user)!;
  const read = vi.fn().mockResolvedValueOnce({
    messages: [{ ...delivery('foreign', 'room.blend'), conversationId: 'other' }, { ...delivery('future', 'room.blend'), createdAt: 400 }],
    hasMore: true, nextBeforeCreatedAt: 50,
  }).mockResolvedValueOnce({
    messages: [human('历史指令不得覆盖当前请求', 'old'), delivery('initial', 'room.blend', 'render.png')], hasMore: false,
  });
  expect(await earlierDocumentIndex(recent, user, { beforeCreatedAt: 100 }, read, lookup)).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(lookup.index)).not.toMatch(/指令|bogus|render\.png|payload|instructions|sourcePath|foreign|future/);
  const prior = priorWork([...recent, user], 'c', user.content, false, lookup.index);
  expect(prior.file).toEqual({ id: 'initial-0', name: 'room.blend', path: 'D:/delivered/initial/room.blend', format: 'blend' });
  expect(prior.names.size).toBe(0);
  expect(priorWork([{ ...user, id: 'subsequent' }], 'c', user.content, false, lookup.index).file).toBeUndefined();
  expect(priorWork([{ ...user, conversationId: 'elsewhere' }], 'elsewhere', user.content, false, lookup.index).file).toBeUndefined();
});

it('leaves duplicates, same-named uploads, and incomplete older searches ambiguous', async () => {
  const user = { ...human('修改之前的 slide.pptx'), createdAt: 1000 };
  const file = delivery('initial', 'slide.pptx');
  for (const mode of ['old', 'recent', 'upload', 'limit', 'stalled']) {
    const recent = mode === 'recent' ? [delivery('recent', 'slide.pptx')] : [];
    const lookup = earlierDeliveryLookup(recent, user)!;
    let cursor = 300;
    const read = vi.fn(async () => ({
      messages: [file, ...(mode === 'old' ? [delivery('another', 'slide.pptx')] : mode === 'upload'
        ? [{ ...human('附件', 'upload'), attachments: [{ id: 'x', messageId: 'upload', type: 'file', path: 'D:/slide.pptx', createdAt: 20 }] }] : [])],
      hasMore: mode === 'limit' || mode === 'stalled', nextBeforeCreatedAt: mode === 'stalled' ? 300 : --cursor,
    }));
    await earlierDocumentIndex(recent, user, { beforeCreatedAt: 300 }, read, lookup);
    const prior = priorWork([...recent, user], 'c', user.content, false, lookup.index);
    expect(read).toHaveBeenCalledTimes(mode === 'limit' ? 8 : 1);
    expect(prior.file, mode).toBeUndefined();
    expect(prior.candidates?.length, mode).toBe(mode === 'recent' || mode === 'old' ? 2 : 1);
  }
});

it('does not open a delivery search for casual messages, new output paths, URLs, resets or new source uploads', () => {
  for (const text of ['你好', '继续', '导出 scene.blend', '修改尺寸到 1.5', '换个话题，改 scene.blend', '查看之前的 https://example.com/page.html']) {
    expect(earlierDeliveryLookup([], human(text)), text).toBeUndefined();
  }
  const user = human('修改之前的 room.blend');
  expect(earlierDeliveryLookup([human('换个话题', 'reset')], user)).toBeUndefined();
  expect(earlierDeliveryLookup([], { ...user, attachments: [{ type: 'file', messageId: user.id, id: 'source', createdAt: 1, path: 'room.blend' }] })).toBeUndefined();
});
