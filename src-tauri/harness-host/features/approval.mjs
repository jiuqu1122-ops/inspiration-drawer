import { randomUUID } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session';
import { ArraySessionData } from '@deepseek-ai/dsh-session-data';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import Approval from '@deepseek-ai/dsh-user-approval';

// A single UI gesture, for one live, already-prompted call. No grant store, no
// policy change, no tools and no model adapter. The product runtime still owns
// authorization, liveness and the actual operation (including settlement).
export async function handleApproval(req, {signal}) {
  const id = s => typeof s === 'string' && s.trim() && s.length <= 300 && !/[\x00-\x1f\x7f]/.test(s);
  if (req.operation !== 'approval_review' || !id(req.conversationId) || !id(req.callId) || !id(req.messageId) || !id(req.toolName)
      || typeof req.allowOnce !== 'boolean' || Object.keys(req).some(k=>!['id','conversationId','operation','callId','messageId','toolName','allowOnce'].includes(k))) throw Error('无效的一次性确认');
  const ctx = new Context();
  let detach;
  try {
    await ctx.plugin(SessionStore); await ctx.plugin(SessionProjection); await ctx.plugin(Approval, {policy:'ask'});
    const sessionId = randomUUID();
    const data = new ArraySessionData(checkSessionLog(sessionId, buildSessionHeader(sessionId), undefined, undefined, 'snapshot'));
    const session = ctx.sessions.prepare(data, { mode: 'create' }); const owner = {session};
    detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    session.append('turn/start', {turn:1});
    ctx.on('approval/request', (request,next) => request.agent === owner && request.toolName === req.toolName && request.callId === req.callId
      ? Promise.resolve(req.allowOnce ? 'allowed-once' : 'rejected') : next());
    const outcome = await ctx.approval.request({agent:owner,toolName:req.toolName,callId:req.callId,signal});
    session.append('turn/end',{turn:1,reason:{kind:'completed'}});
    return {callId:req.callId, messageId:req.messageId, conversationId:req.conversationId, outcome};
  } finally { try { detach?.(); } finally { await ctx.fiber.dispose(); } }
}
