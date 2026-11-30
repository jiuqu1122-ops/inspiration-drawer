import { randomUUID } from 'node:crypto';

export function createDesktopChatBridge(authorize, timeoutMs = 360_000) {
  const pending = new Map();
  let snapshot = null;

  function finish(id, result) {
    const turn = pending.get(id);
    if (!turn) return;
    pending.delete(id);
    clearTimeout(turn.timer);
    turn.resolve(result);
  }

  async function send(pluginContext, text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 12_000) {
      throw new Error('请输入 1 到 12000 字的聊天消息。');
    }
    const owner = await authorize(pluginContext);
    if (!owner) throw new Error('请先在灵感harness 的插件设置中允许桌宠使用当前会话。');
    if (pending.size >= 8 || [...pending.values()].some(turn => turn.owner.name === owner.name)) {
      throw new Error('上一条桌宠消息仍在处理中。');
    }
    const id = randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(id, { status: 'error', text: '等待主聊天回复超时。' }), timeoutMs);
      timer.unref();
      pending.set(id, { id, owner, text: text.trim(), resolve, timer, claimed: false });
    });
  }

  const isAllowed = async (isEligible, owner) => {
    try { return await isEligible(owner); }
    catch { return false; }
  };

  async function claim(isEligible) {
    for (const turn of pending.values()) {
      if (turn.claimed) continue;
      // Reserve before authorizing so simultaneous polls cannot claim the same message.
      turn.claimed = true;
      const eligible = await isAllowed(isEligible, turn.owner);
      if (pending.get(turn.id) !== turn) continue;
      if (!eligible) {
        finish(turn.id, { status: 'error', text: '桌宠聊天权限已停用。' });
        continue;
      }
      return { id: turn.id, text: turn.text };
    }
    return null;
  }

  async function complete(id, status, text, isEligible) {
    const turn = pending.get(id);
    if (!turn?.claimed || !['completed', 'cancelled', 'error', 'busy'].includes(status)
      || typeof text !== 'string' || text.length > 24_000) return false;
    const eligible = await isAllowed(isEligible, turn.owner);
    if (pending.get(id) !== turn) return false;
    finish(id, eligible ? { status, text } : { status: 'error', text: '桌宠聊天权限已停用。' });
    return true;
  }

  function revoke(name) {
    for (const turn of pending.values()) {
      if (turn.owner.name === name) finish(turn.id, { status: 'error', text: '桌宠聊天权限已停用。' });
    }
  }

  const hasPending = () => [...pending.values()].some(turn => !turn.claimed);

  function updateContext(context) {
    const { conversationId, model, workspace, permission, busy } = context ?? {};
    const valid = typeof conversationId === 'string' && /^chat-conversation-[\w-]{1,180}$/.test(conversationId)
      && (model === null || typeof model === 'string' && model.length <= 200)
      && (workspace === null || typeof workspace === 'string' && workspace.length <= 4096 && !workspace.includes('\0'))
      && ['read_only', 'workspace', 'full'].includes(permission) && typeof busy === 'boolean';
    snapshot = valid ? { value: { conversationId, model, workspace, permission, busy }, expiresAt: Date.now() + 5000 } : null;
  }

  async function getContext(pluginContext) {
    const owner = await authorize(pluginContext);
    if (!owner?.shareContext) throw new Error('请先在插件设置中允许读取当前会话信息。');
    return snapshot && snapshot.expiresAt > Date.now() ? { ...snapshot.value } : null;
  }

  return { send, claim, complete, revoke, hasPending, updateContext, getContext };
}
