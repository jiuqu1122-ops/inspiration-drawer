import { useSyncExternalStore } from 'react';
import type { WorkflowResultCardData } from '../../agentModel';
import { getChatAccountScope } from '../storage/chatAccountScope';

let workflowResult: WorkflowResultCardData | undefined;
let workflowOwner: string | null = null;
const listeners = new Set<() => void>();
let conversationRequest: { id: string; title: string; canvasId: string; nodeId: string } | undefined;
const conversationListeners = new Set<() => void>();
let conversationSequence = 0;
let requestOwner: string | null = null;

export const setCanvasWorkflowProgress = (result?: WorkflowResultCardData) => {
  workflowOwner = getChatAccountScope();
  workflowResult = result;
  listeners.forEach(listener => listener());
};

export const getCanvasWorkflowProgress = (account = getChatAccountScope()) =>
  workflowOwner === account ? workflowResult : undefined;

export const subscribeCanvasWorkflowProgress = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useCanvasWorkflowProgress = (account = getChatAccountScope()) => useSyncExternalStore(
  subscribeCanvasWorkflowProgress,
  () => getCanvasWorkflowProgress(account),
  () => getCanvasWorkflowProgress(account),
);

export const requestCanvasWorkflowConversation = (workflowName: string, canvasId = 'default', nodeId = 'workflow') => {
  conversationSequence += 1;
  requestOwner = getChatAccountScope();
  conversationRequest = {
    id: `workflow-conversation-${Date.now()}-${conversationSequence}`,
    canvasId, nodeId,
    title: workflowName.trim().slice(0, 72) || '工作流运行',
  };
  conversationListeners.forEach(listener => listener());
};

export const getCanvasWorkflowConversationRequest = (account = getChatAccountScope()) =>
  requestOwner === account ? conversationRequest : undefined;

const subscribeCanvasWorkflowConversationRequest = (listener: () => void) => {
  conversationListeners.add(listener);
  return () => conversationListeners.delete(listener);
};

export const useCanvasWorkflowConversationRequest = (account = getChatAccountScope()) => useSyncExternalStore(
  subscribeCanvasWorkflowConversationRequest,
  () => getCanvasWorkflowConversationRequest(account),
  () => getCanvasWorkflowConversationRequest(account),
);
