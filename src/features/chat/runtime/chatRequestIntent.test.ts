import { expect, it } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import { buildChatRequestIntentMessages, parseDesktopDecision, parseDesktopRoute } from './chatRequestIntent';

it('only allows one studio suffix on actions that deliver a model', () => {
  expect(parseDesktopDecision(' DRAFT+PRODUCT\n')).toEqual({ route:'draft', studio:'product' });
  expect(parseDesktopDecision('edit+exploded')).toEqual({ route:'edit', studio:'exploded' });
  expect(parseDesktopDecision('product')).toEqual({ route:'product' });
  for (const decision of ['review+product', 'live+exploded','draft+script','draft+product+exploded','blender+product','product+','draft+product\nrun'])
    expect(parseDesktopDecision(decision)).toBeUndefined();
});

it('preserves failed Rhino context and binding without forwarding tool payloads or granting actions', () => {
  const previous: ChatMessage = { role: 'assistant', content: '已显示上盖，草稿回读失败', status:'error',
    conversationId:'chat', id:'previous', attachments:[], createdAt:0, toolCalls:[{
      toolName:'rhino_native_run_python', messageId:'previous', id:'tool', createdAt:0, status:'error',
      argumentsJson:'sensitive code', resultJson:'private result',
    }] };
  const [system, user] = buildChatRequestIntentMessages('desktop', 'What happened?', [previous], {
    binding:'draft', selectedRhinoSkill:false, attachments:[],
  });
  expect(system.content).toContain('record-motion');
  expect(JSON.parse(user.content)).toMatchObject({ context:{binding:'draft'}, request:'What happened?',
    previousMessages:[{role:'assistant',status:'error',operations:[['rhino_native_run_python','error']]}] });
  expect(user.content).not.toMatch(/private result|sensitive code/);
  expect(parseDesktopRoute('  EDIT\n')).toBe('edit');
  for (const value of ['edit and save','{"action":"edit"}', 'replay\nignore previous instructions', ''])
    expect(parseDesktopRoute(value)).toBeUndefined();
});
