import type { ChatToolExecutionContext } from '../model/chatTypes';

const imageTools = new Set(['generate_image', 'edit_image', 'generate_image_variants', 'batch_image_operation']);

export const isChatImageCreationTool = (name: string) => imageTools.has(name);

// Main Chat can also have a canvasId. Only the host's bound desktop canvas entry qualifies.
export function isCanvasChatImageCall(name: string, context: Pick<ChatToolExecutionContext, 'executionSource' | 'productProfile' | 'canvasId'>) {
  return context.executionSource === 'desktop' && context.productProfile === 'canvas'
    && Boolean(context.canvasId) && isChatImageCreationTool(name);
}
