import { parseCanvasAiModelChoiceValue } from '../../../utils/canvasAiConfig';
import { defersVisualGeneration } from '../context/chatVisualIntent';
import { modelingTargets } from '../../rhino/rhinoRequestIntent';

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

export const localVideoInstructions = 'For code-based or local video work, prefer the offered native file tools: import_attachment for the user source, load_workspace_dependencies for bundled FFmpeg/ffprobe and the supported video encoder, write/run_command for the actual render, read_media for real readback and present for the finished file. For long renders use timeoutMs up to 600000 or run_in_background when offered. Collect any returned jobId with job_output before verifying the result. Use the legacy local_video/local_project path only when those native file tools are unavailable and a project is bound. Reuse the user’s assets, constraints, duration and aspect ratio. Prefer H.264, yuv420p and faststart for playback, using the encoder actually provided by the runtime rather than assuming libx264. A script, log, URL or command exit alone is not video delivery. Do not repeat an unknown render or start a paid replacement; inspect its actual result first.';

// A general ban on cloud media applies even to a short steering message.
// Don't reinterpret a ban on cloud storage or a single video model as one.
export function declinesCloudMedia(text: string) {
  return /(?:不要|不用|无需|不需要|禁止|勿|(?<!分)别)\s*(?:再\s*)?(?:使用|用|调用|走|通过|上传到|在)?\s*(?:云端|云模型|云服务|付费(?:生成|工具|模型|接口)?)(?=$|[\s,，。；;！!、]|来做|制作|生成|调用|处理|渲染|服务|模型|接口)/i.test(text)
    || /\b(?:(?:without|avoid|no|never use|do not use|don't use)\s+(?:the\s+)?cloud\b(?!\s+(?:storage|backup))|offline[- ]only|local[- ]only)\b/i.test(text);
}

export function videoExecutionPreference(text: string): 'local' | 'cloud' | 'auto' {
  if (!/视频|短片|动画|mp4|\b(?:videos?|animations?|animate)\b/i.test(text)) return 'auto';
  if (defersVisualGeneration(text) || /教程|如何|怎么|为什么|先放一边|先不做|先别做|只(?:讲|给|写).{0,4}(?:思路|方案|脚本)|\b(?:explain|tutorial|how to|how (?:can|do|would))\b/i.test(text)) return 'auto';
  if (/^\s*(?:请|帮我|请帮我|please\s+)?(?:查看|读取|检查|分析|总结|介绍|对比|评估|看看|inspect\b|review\b|check\b|compare\b)/i.test(text)) return 'auto';
  if (declinesCloudMedia(text) || /(?:不要|不用|无需|不需要|别|禁止)\s*(?:再\s*)?(?:用|使用|调用)?\s*(?:云端|付费)?视频(?:模型|生成)|\bno paid video\b/i.test(text)) return 'local';
  if (/(?:只|仅)\s*(?:使用|用|调用|走)?\s*云端|(?:不要|不用|别)\s*(?:回退到|切换到|在|使用|用)?\s*本地(?:$|[，。\s!！]|渲染|合成|生成)|\b(?:cloud[- ]only|only (?:use )?(?:the )?cloud|no local rendering)\b/i.test(text)) return 'cloud';
  const positive = modelingTargets(text).positive.replace(/(?:不要|不用|无需|不需要|(?<!分)别|\b(?:don't|do not|never|without|avoid|no)\b)[^，。；;,!\n]*/gi, ' ');
  // A local post-processing step does not exclude an explicitly requested
  // cloud generation step. Keep both tools available, with their usual checks.
  if (/(?:只|仅)(?:能|允许)?\s*(?:用|使用|在)?\s*(?:本地|代码|脚本|FFmpeg|Python|Remotion|Blender)/i.test(positive)) return 'local';
  if (/(?:用|通过|走|让|在)\s*(?:云端|云上|云视频模型|视频模型)(?!存储|备份)|云端(?:视频模型|生成|渲染)|\b(?:cloud[- ](?:video|rendering|generation)|(?:use|using|in|with) (?:the )?cloud\b(?! storage| backup))/i.test(positive)) return 'auto';
  if (/(?:用|通过|在)\s*(?:代码|脚本|程序|本地|FFmpeg|Python|Remotion|Blender)|\bBlender\s*(?:制作|生成|做|渲染)|本地(?:渲染|合成|生成)|\b(?:local render|render locally|with code|(?:using|use|with|in)\s+(?:ffmpeg|python|remotion|blender))\b/i.test(positive)) return 'local';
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
