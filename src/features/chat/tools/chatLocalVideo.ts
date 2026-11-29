import { parseCanvasAiModelChoiceValue } from '../../../utils/canvasAiConfig';

export const LOCAL_VIDEO = 'local_video';
export const LOCAL_VIDEO_FALLBACK = 'local_video_fallback';

export const localVideoTool = {
  type: 'function' as const,
  function: {
    name: LOCAL_VIDEO,
    description: 'Prepare or deliver a locally rendered MP4 in the selected project. Use environment to discover existing FFmpeg and Python. Use local_project to write a script and run the render command within the selected DSH scope. Use publish with the actual project-relative MP4 path after rendering to show the playable result in Chat.',
    parameters: { type: 'object', additionalProperties: false, required: ['operation'], properties: {
      operation: { type: 'string', enum: ['environment', 'publish'] },
      path: { type: 'string', maxLength: 512, description: 'Project-relative MP4 path from the actual successful render. Only used for publish.' },
    } },
  },
};

export const localVideoInstructions = 'For an explicitly code-based or local video request, use local_video and local_project directly. For a cloud video receipt with kind local_video_fallback, continue the same task via local_video and local_project. Reuse the user’s assets, constraints, duration and intended aspect ratio. Use environment to locate installed encoders, write an actual render script when needed, run its command within the selected DSH scope, and use publish to return the resulting MP4. Prefer H.264 with yuv420p and faststart for playback. If FFmpeg is not on PATH, the reported path can be used directly, or check whether Python has imageio_ffmpeg. Do not install dependencies without authorization. A script, log, URL or command exit alone is not a video delivery. Do not claim a render succeeded before publish provides media.';

export function videoExecutionPreference(text: string): 'local' | 'cloud' | 'auto' {
  if (!/视频|短片|动画|mp4|\bvideo\b|\banimation\b/i.test(text)) return 'auto';
  if (/只用云端|仅(?:用|使用)云端|不要(?:回退|切换)到本地|cloud.only|only (?:use )?(?:the )?cloud/i.test(text)) return 'cloud';
  if (/用(?:代码|脚本|程序|本地|FFmpeg|Python|Remotion)|本地(?:渲染|合成|生成)|不要(?:用)?(?:云端|视频模型)|\b(?:local render|render locally|with code|using (?:ffmpeg|python|remotion))\b/i.test(text)) return 'local';
  return 'auto';
}

export function imageOnlyVideoModel(model: unknown) {
  if (typeof model !== 'string') return false;
  const candidates = parseCanvasAiModelChoiceValue(model)?.providerCandidates;
  const known = candidates?.filter(candidate => candidate.capabilities?.length);
  return Boolean(known?.length && known.every(candidate => candidate.capabilities?.includes('IMAGE')
    && !candidate.capabilities.some(value => /VIDEO/.test(value))));
}

// The generator reports terminal errors via its state updates. Empty, cancelled
// and uncertain results without a terminal state must keep their normal handling.
export class ChatCloudVideoFailed extends Error {}
