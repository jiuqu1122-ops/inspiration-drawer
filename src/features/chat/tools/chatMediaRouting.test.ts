import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import { isCanvasRhinoModelingRequest, requestedRhinoMajor } from '../../rhino/rhinoRequestIntent';
import { isBlenderCreationRequest } from './chatBlender';
import { isFormaBuildRequest, requestedModelEngine } from './chatFormaModel';
import { videoExecutionPreference } from './chatLocalVideo';

describe('local creation intent', () => {
  it.each([
    '用 Blender 做一个产品动画',
    '不要用 Rhino9 改用 Blender 制作动画',
    'Blender 制作一段产品动画',
    '请在 Blender 里渲染 10 秒短片',
    'Make an animation with Blender',
    '做个视频，不要调用云端',
    '做一段动画，不要使用视频模型',
    '制作 MP4，别用付费视频生成',
    '请用 FFmpeg 合成视频',
    'Please make a video without cloud generation.',
  ])('keeps video generation local for %s', text => {
    expect(videoExecutionPreference(text)).toBe('local');
  });

  it.each([
    '请做一段 5 秒视频',
    '检查这段用 Blender 制作的视频',
    '这个视频讲了什么？',
    '不要用 Blender 做动画',
    '别用 Python 生成视频',
    '如何用 Blender 制作动画？',
    '用 Blender 做动画先放一边，我的聊天怎么断了？',
    'Explain how to make a video using Python.',
    '做一个视频，不要用云端存储',
  ])('does not choose a local renderer for %s', text => {
    expect(videoExecutionPreference(text)).toBe('auto');
  });

  it.each(['只使用云端生成视频', '做一段视频，不要在本地渲染', '动画仅用云端，不要用 Blender'])(
    'respects explicit cloud-only instructions for %s', text => {
      expect(videoExecutionPreference(text)).toBe('cloud');
    });

  it.each([
    ['别用犀牛建模，使用 Blender', 'blender'],
    ['不要调用 Blender 改用 Rhino 9 建模', 'rhino'],
    ['不要用 Blender，用犀牛重新建模', 'rhino'],
    ['不要修改 Rhino 原文档，请用 Rhino 创建新模型', 'rhino'],
    ['不要导出 .3dm，请用 Rhino 建模', 'rhino'],
    ['不用 Rhino9，改用 Blender 重新建模', 'blender'],
    ['不要用犀牛，直接在本地参数化建模', undefined],
    ['不要调用 Blender，先讨论方案', undefined],
    ['Do not use Rhino9 to create this model.', undefined],
  ])('respects explicit engine exclusions for %s', (text, engine) => {
    expect(requestedModelEngine(text)).toBe(engine);
  });

  it.each(['如何用 Blender 建模？', '检查 Blender 的渲染设置', 'Inspect the current Blender model.', '动画先放一边，看看 Blender 为什么不能用？'])(
    'keeps the creation workflow out of Blender inspection and questions: %s', text => {
      expect(isBlenderCreationRequest(text)).toBe(false);
    });

  it('preflights the requested Rhino switch but does not treat an exclusion as a write request', () => {
    expect(isCanvasRhinoModelingRequest('不要用 Blender 改用 Rhino9 建模一个底座')).toBe(true);
    expect(isCanvasRhinoModelingRequest('不要用 Blender 建模')).toBe(false);
    expect(isCanvasRhinoModelingRequest('外壳加厚，别用 Rhino 9 建模', true)).toBe(false);
  });

  it.each(['别用 Rhino 8，改用 Rhino9 建模', '不要调用犀牛8改用犀牛9建模'])(
    'preserves an explicit switch between installed Rhino versions: %s', text => {
      expect(requestedModelEngine(text)).toBe('rhino');
      expect(requestedRhinoMajor(text)).toBe(9);
      expect(isCanvasRhinoModelingRequest(text)).toBe(true);
      expect(requestedRhinoMajor('别用 Rhino 8')).toBeUndefined();
    });

  it.each([
    ['rhino_build', '外壳加厚 2mm，别用 Rhino9'],
    ['rhino_build', '把模型改得更圆，不要用犀牛'],
    ['mcp__blender__get_scene_info', '把外壳加厚，别调用 Blender'],
  ])('does not reselect an excluded engine from %s', (toolName, text) => {
    const previous = { toolCalls: [{ status: 'completed', toolName }] } as ChatMessage;
    expect(requestedModelEngine(text, previous)).toBeUndefined();
  });

  it('does not force local modeling when asked for a video or when modeling is declined', () => {
    expect(isFormaBuildRequest('请用 Blender 为产品建模并制作动画')).toBe(false);
    expect(isFormaBuildRequest('不要用犀牛建模')).toBe(false);
    expect(isFormaBuildRequest('不要用犀牛，改用本地参数化建模')).toBe(true);
  });
});
