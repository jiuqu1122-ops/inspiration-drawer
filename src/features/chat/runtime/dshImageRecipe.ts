import { invoke } from '@tauri-apps/api/core';

type RecipeDraft = { ref: string; details: string };
type Recipe = {
  ref: string;
  title: { zh?: string; en?: string };
  prompt: string;
  slots: { name: string; label: { zh?: string; en?: string }; default: string }[];
  inputs: { label: { zh?: string; en?: string } }[];
  params: { size?: string; quality?: string; frames?: number };
};

const recipeStart = /^(?:用「[^\r\n」]+」玩法画一张图（|照这张图的做法再画一张（|Draw a picture with the "[^\r\n"]+" recipe \(|Draw another one the way this picture was made \()recipe:\s*((?:builtin|mine|community|image|s[a-f0-9]{8}):[A-Za-z0-9-]{1,60})[）)][。.]\s*/;

export function readImageRecipeDraft(text: string): RecipeDraft | undefined {
  const trimmed = text.trim();
  const match = recipeStart.exec(trimmed);
  return match ? { ref: match[1], details: trimmed.slice(match[0].length) } : undefined;
}

function aspectRatio(size?: string) {
  const match = /^(\d{1,5})x(\d{1,5})$/.exec(size ?? '');
  if (!match) return undefined;
  const [width, height] = [Number(match[1]), Number(match[2])];
  if (!width || !height) return undefined;
  let a = width;
  let b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a}`;
}

export async function prepareImageRecipe(conversationId: string, draft: RecipeDraft, attachmentIds: string[]) {
  const recipe = await invoke<Recipe>('desktop_harness_capability', {
    conversationId, request: { operation: 'plugin_image_recipe_read', ref: draft.ref },
  });
  if (recipe?.ref !== draft.ref || !recipe.prompt?.trim() || !Array.isArray(recipe.slots)
      || !Array.isArray(recipe.inputs) || !recipe.params) {
    throw new Error('图片插件未返回可用的玩法。');
  }
  const title = recipe.title?.zh || recipe.title?.en || draft.ref;
  if (recipe.params.frames) throw new Error(`「${title}」是 GIF 动图玩法。当前钱包生图只支持静态图片玩法。`);
  if (attachmentIds.length < recipe.inputs.length) {
    throw new Error(`「${title}」需要 ${recipe.inputs.length} 张参考图，请在这条消息里附上图片后重试。`);
  }
  const labels = new Map<string, string>();
  const defaults = new Map<string, string>();
  for (const slot of recipe.slots) {
    defaults.set(slot.name, slot.default);
    for (const label of [slot.name, slot.label.zh, slot.label.en]) {
      if (label) labels.set(label.toLowerCase(), slot.name);
    }
  }
  const values = new Map<string, string>();
  const extras: string[] = [];
  let readingExtra = false;
  for (const line of draft.details.split(/\r?\n/)) {
    if (/^(?:参考图已附上：|Attached:\s)/.test(line)) continue;
    const field = /^([^:：]+)[:：]\s*(.*)$/.exec(line);
    const slot = !readingExtra && field && labels.get(field[1].trim().toLowerCase());
    if (slot && field && field[2].trim()) {
      values.set(slot, field[2].trim());
    } else if (line.trim()) {
      readingExtra = true;
      extras.push(line);
    }
  }
  // If a pasted draft has only a four-character replacement for its
  // four-character text field, resolve the replacement before rendering.
  const fourHanzi = /^\p{Script=Han}{4}$/u;
  if (extras.length === 1 && fourHanzi.test(extras[0].trim())) {
    const matchingSlots = [...defaults].filter(([name, value]) => !values.has(name) && fourHanzi.test(value));
    if (matchingSlots.length === 1) values.set(matchingSlots[0][0], extras.pop()!.trim());
  }
  const subjectSlots = recipe.slots.filter(slot => /^(?:main_?subject|subject|character|mascot|animal|product|object)$/i.test(slot.name));
  const explicitSubject = subjectSlots.some(slot => values.has(slot.name));
  if (attachmentIds.length && !recipe.inputs.length) {
    for (const slot of subjectSlots) {
      if (!values.has(slot.name)) values.set(slot.name, 'the subject in the supplied reference image(s)');
    }
  }
  const referenceDirection = !attachmentIds.length ? '' : recipe.inputs.length
    ? 'Use the supplied images in this order: ' + recipe.inputs.map(input => input.label.en || input.label.zh).join(', ')
    : explicitSubject ? 'Use the attached images as visual references for the requested subject.'
    : 'Keep the subject and its distinctive appearance from the attached images. Apply the recipe style to that subject.';
  const filled = recipe.prompt.replace(/\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}/g,
    (_, name: string) => values.get(name) || defaults.get(name) || name.replace(/_/g, ' '));
  const extra = extras.join('\n').trim();
  const ratio = aspectRatio(recipe.params.size);
  return {
    title,
    args: {
      prompt: [filled, referenceDirection, extra && `Additional direction (applies where it overrides recipe defaults): ${extra}`].filter(Boolean).join('\n\n'),
      ...(ratio ? { aspectRatio: ratio } : {}),
      ...(recipe.params.quality ? { quality: recipe.params.quality } : {}),
      ...(attachmentIds.length ? { attachmentIds } : { useAttachedImages: false }),
      count: 1,
    },
  };
}
