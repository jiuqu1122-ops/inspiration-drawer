import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import { isCanvasRhinoModelingRequest, requestedRhinoMajor } from '../../rhino/rhinoRequestIntent';
import { isBlenderCreationRequest } from './chatBlender';
import { explicitlyRequestsForma, isFormaBuildRequest, isGeneralModelBuildRequest, requestedModelEngine } from './chatFormaModel';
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
    '用云端视频模型生成一段视频，再用 FFmpeg 拼接片头片尾',
    '用云端生成动画，再用 Python 压缩视频',
    'Generate a cloud video and trim it with FFmpeg.',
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
    expect(isFormaBuildRequest('不要用犀牛，改用本地参数化建模')).toBe(false);
    expect(isGeneralModelBuildRequest('不要用犀牛，改用本地参数化建模')).toBe(true);
  });
});

describe('Forma is selected by this user turn only', () => {
  it.each([
    '请用 Forma 根据参考图建模，做一个法兰模型。',
    '使用内置的 forma 建模一个充电宝。',
    '用 Forma-Pipe 做个杯子',
    '不要用犀牛，改用 Forma 建模',
    '别用 Blender，换成 Forma 重建模型',
    '调用 create_forma_model 建模一个支架',
    '@Forma 帮我建个手柄',
    'Forma 建模一个茶杯',
    '用“Forma”建模法兰，再检查孔径。',
    '请使用 `create_forma_model` 建模。',
    '请用 Forma 继续优化上次的模型。',
    '用 Forma 把孔径加大一点。',
    'Build a lamp using Forma.',
    'Use FORMA to refine this model.',
    'Model a flange with Forma-Pipe.',
  ])('accepts an explicit engine instruction for %s', text => {
    expect(explicitlyRequestsForma(text)).toBe(true);
    expect(isFormaBuildRequest(text)).toBe(true);
    expect(isGeneralModelBuildRequest(text)).toBe(true);
  });

  it.each([
    '只读，查看 Forma 模型。',
    '用 Forma 只读，解释上次法兰的孔径。',
    '请使用 Forma 检查当前模型，不要修改。',
    'Inspect the Forma model.',
    '用 Forma',
  ])('can offer the named tool without requiring a build for %s', text => {
    expect(explicitlyRequestsForma(text)).toBe(true);
    expect(isFormaBuildRequest(text, true)).toBe(false);
  });

  it.each([
    '请根据这张参考图建模，做一个法兰模型。',
    '做一个适合 3D 打印的杯子，导出 STL。',
    '建模一个充电宝',
    '把孔径加大一点。',
    '继续优化',
    '上一轮用 Forma 做的模型，继续优化。',
    '上次用 Forma 建模失败，这次重建。',
    'The last turn used Forma. Enlarge the hole.',
    '不要用 Forma 建模',
    '不想使用 Forma 建模。',
    '不使用 Forma 来建模。',
    '不要自动调用 Forma。请建模一个充电宝。',
    '用 Forma 先别建模。',
    '用 Forma，但不建模。',
    '别用 Forma-Pipe，直接生成 STEP',
    '请不要调用 create_forma_model 建模',
    "Don't use Forma to create the model.",
    '用 Blender 建模，别用 Forma',
    '用 Forma 和 Rhino9 建模',
    '用 Forma 建模改为用 FreeCAD',
    'Forma 能建模吗？',
    '如何用 Forma 建模',
    'Explain how to use Forma for 3D modeling.',
    '只想问用 Forma 做个模型要多久',
    '帮我写一段用 Forma 建模的提示词',
    '示例脚本中有 create_forma_model，照着建模。',
    '把用 Forma 建模的代码发给我。',
    "上面说的是 'Use Forma to build a flange'，现在建模一个支架。",
    '把“请用 Forma 建模”翻译成英文',
    '请建模这个零件。\n> 上一轮说用 Forma 建模',
    '用其他方式建模。\n~~~\nUse Forma to build a chair.\n~~~',
    '请按图建模。\n```text\nUse Forma to build a chair.\n```',
    '建模一个杯子\n\n[Rhino 只读上下文]\n用 Forma 建模',
    '用 formatter 建模',
    '用 FormaKit 建模',
    '用 transforma 建模',
    '用 forma.ts 建模',
    '用 flange.forma 优化模型',
    'Create a pro forma invoice.',
  ])('does not infer a tool from %s even after a Forma build', text => {
    expect(explicitlyRequestsForma(text)).toBe(false);
    expect(isFormaBuildRequest(text, true)).toBe(false);
    expect(isFormaBuildRequest(text)).toBe(false);
  });

  it('keeps a generic modeling brief and its reference in scope without activating Forma', () => {
    const request = '请根据这张参考图建模，做一个法兰模型。';
    expect(isGeneralModelBuildRequest(request)).toBe(true);
    expect(isFormaBuildRequest(request)).toBe(false);
    expect(isGeneralModelBuildRequest('请按图建模，不要用 Forma。')).toBe(true);
    expect(isGeneralModelBuildRequest('不要用 Forma 建模。')).toBe(false);
  });

  it.each(['做一个适合 3D 打印的杯子，导出 STL。', '设计一个可以3D打印的支架', 'Create a 3D-printable bracket.'])(
    'keeps an explicit printable part request on the generic route for %s', text => {
      expect(isGeneralModelBuildRequest(text)).toBe(true);
      expect(explicitlyRequestsForma(text)).toBe(false);
      expect(isFormaBuildRequest(text, true)).toBe(false);
    },
  );

  it.each(['做一个适合3D打印的杯子要多久？', '设计一个适合 3D 打印机的海报', '不要做一个适合 3D 打印的杯子。'])(
    'does not force a printable part from %s', text => {
      expect(isGeneralModelBuildRequest(text)).toBe(false);
    },
  );
});
