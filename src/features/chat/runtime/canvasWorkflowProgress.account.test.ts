import { afterEach, expect, it } from 'vitest';
import { setChatAccountScope } from '../storage/chatAccountScope';
import { getCanvasWorkflowConversationRequest, getCanvasWorkflowProgress,
  requestCanvasWorkflowConversation, setCanvasWorkflowProgress } from './canvasWorkflowProgress';
import type { WorkflowResultCardData } from '../../agentModel';

afterEach(() => setChatAccountScope(null));

it('only offers a pending workflow and its result to the initiating account', () => {
  setChatAccountScope('a');
  const result = { workflowNodeId: 'node', workflowName: 'private' } as WorkflowResultCardData;
  requestCanvasWorkflowConversation('private', 'canvas', 'node');
  setCanvasWorkflowProgress(result);
  expect(getCanvasWorkflowConversationRequest()?.title).toBe('private');
  expect(getCanvasWorkflowProgress()).toBe(result);
  expect(getCanvasWorkflowConversationRequest('b')).toBeUndefined();
  expect(getCanvasWorkflowProgress('b')).toBeUndefined();
  setChatAccountScope(null);
  expect(getCanvasWorkflowConversationRequest()).toBeUndefined();
  expect(getCanvasWorkflowProgress()).toBeUndefined();
  setChatAccountScope('b');
  expect(getCanvasWorkflowConversationRequest()).toBeUndefined();
  expect(getCanvasWorkflowProgress()).toBeUndefined();
});
