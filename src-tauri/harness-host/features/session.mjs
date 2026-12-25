import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session';
import { ArraySessionData } from '@deepseek-ai/dsh-session-data';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import { buildSessionEventSearchDocuments, compileSessionTextFilter, filterSessionEventDocuments } from '@deepseek-ai/dsh-session-query';
import { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title';

const MAX_MESSAGES = 512;
const MAX_TRANSCRIPT_BYTES = 192 * 1024;
const tooLarge = () => new Error('这段对话超过正文投影上限（512 条或 192 KiB）。请用“导出完整会话日志”获取原始记录。');
const fieldNames = ['id', 'operation', 'conversationId', 'accountId']; // Native binds accountId before dispatch.
const statuses = new Set(['completed', 'streaming', 'cancelled', 'error']);
// Same desktop/archive scope as the workbench. Database keys are always bound, never paths.
const desktopConversation = `FROM chat_conversations WHERE id = ? AND account_key = ? AND archived = 0
  AND id NOT GLOB 'rhino-chat-conversation-*' AND title NOT GLOB 'Rhino 对话*'`;
const visibleMessages = `FROM chat_messages WHERE conversation_id = ? AND role IN ('user', 'assistant') AND content != ''`;

function libraryPath(directory) {
  // dispatchLocalFeature supplies <app data>/harness/local-features/session. Never discover other profiles or create a DB.
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('本地会话库位置无效');
  const features = dirname(directory), harness = dirname(features);
  if (basename(directory) !== 'session' || basename(features) !== 'local-features' || basename(harness) !== 'harness') {
    throw new Error('本地会话库位置无效');
  }
  return join(dirname(harness), 'library.db');
}

async function withLibrary(directory, read) {
  const path = libraryPath(directory);
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false, timeout: 1500 });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    return await read(db);
  } catch (error) {
    if (error?.code === 'ERR_SQLITE_ERROR') throw new Error('无法读取本地会话库；请确认抽屉历史可用后重试。', { cause: error });
    throw error;
  } finally {
    db?.close(); // Also ends the read snapshot; no migration, write, index or retained session.
  }
}

// Synthetic coordinates are never persisted/exposed as history provenance. Only Drawer IDs and times identify records.
function messageEvents(rows, firstSeq = 0) {
  let turn = 0, step = 0;
  return rows.map(({ id, role, text, time }, index) => {
    const content = [{ type: 'text', text }];
    const event = { seq: firstSeq + index, time, surfaceOp: 'append' };
    if (role === 'user') {
      turn++;
      step = 0;
      return { ...event, type: 'user/message', data: { id, role, content, source: { kind: 'user' } } };
    }
    // The canonical assistant envelope requires a source; the Drawer DB has no per-message model attribution.
    return { ...event, type: 'assistant/message', data: { turn, step: ++step, stream: [], message: {
      id, role, content, source: { kind: 'model', provider: 'drawer', model: 'unknown' },
    } } };
  });
}

async function searchHistory(db, id, accountId, query, signal) {
  const chat = db.prepare(`SELECT title ${desktopConversation}`).get(id, accountId);
  if (!chat) return { matched: false };
  if (compileSessionTextFilter(query).test(chat.title)) return { matched: true };
  const filters = [{ kind: 'text', text: query }];
  // Drawer rows are the current state (no Harness replacement edges). Each append-only window can be
  // folded independently through the official semantic-document builder/filter without indexing a second ledger.
  const hit = rows => filterSessionEventDocuments(buildSessionEventSearchDocuments(id, messageEvents(rows)), filters).length > 0;
  let rows = [], bytes = 0, nextYield = performance.now() + 8;
  for (const row of db.prepare(`SELECT id, role, content AS text, created_at AS time ${visibleMessages} ORDER BY created_at, id`).iterate(id)) {
    rows.push(row);
    bytes += Buffer.byteLength(row.text);
    if (rows.length < 32 && bytes < 64 * 1024 && performance.now() < nextYield) continue;
    if (hit(rows)) return { matched: true };
    rows = []; bytes = 0;
    if (performance.now() >= nextYield) {
      await yieldToHost();
      signal?.throwIfAborted();
      nextYield = performance.now() + 8;
    }
  }
  return { matched: rows.length > 0 && hit(rows) };
}

function readTranscript(db, id, accountId) {
  const chat = db.prepare(`SELECT title, created_at AS createdAt ${desktopConversation}`).get(id, accountId);
  if (!chat) throw new Error('此会话不在可读取的工作台历史中。');
  // Size-gate individual bodies in SQLite before materializing them in JS. Reject, never export a silent prefix.
  const rows = db.prepare(`SELECT id, role, status, created_at AS time,
    CASE WHEN octet_length(content) <= ${MAX_TRANSCRIPT_BYTES} THEN content END AS text
    ${visibleMessages} ORDER BY created_at, id LIMIT ${MAX_MESSAGES + 1}`).iterate(id);
  const messages = [];
  let bytes = Buffer.byteLength(chat.title);
  if (bytes > MAX_TRANSCRIPT_BYTES) throw tooLarge();
  for (const row of rows) {
    if (messages.length === MAX_MESSAGES || row.text === null) throw tooLarge();
    bytes += Buffer.byteLength(row.text) + Buffer.byteLength(row.id);
    if (bytes > MAX_TRANSCRIPT_BYTES) throw tooLarge();
    messages.push(row);
  }
  return { chat, messages };
}

async function projectTranscript(id, { chat, messages }) {
  const ctx = new Context();
  try {
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjection);
    // Register only the upstream pure title fold, not the title generator or an agent/profile.
    const title = await ctx.sessionProjections.register(titleProjectionDefinition);
    const seed = [];
    if (chat.title) seed.push({ type: 'session/title', seq: 0, time: chat.createdAt,
      data: { title: chat.title, source: { kind: 'provider', provider: 'drawer-history' }, messageSeqs: [] } });
    seed.push(...messageEvents(messages, seed.length));
    const status = new Map(messages.map(row => [row.id, statuses.has(row.status) ? row.status : 'unknown']));
    // A detached, array-backed view only: never create a second persisted history.
    const data = new ArraySessionData(checkSessionLog(id, buildSessionHeader(id, { createdAt: chat.createdAt }), seed, undefined, 'snapshot'));
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    const result = { conversationId: session.id, title: title.stateOf(session) ?? '',
      messages: session.deriveMessages().map(message => ({ id: message.id, role: message.role,
        text: message.content[0].text, status: status.get(message.id) })) };
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_TRANSCRIPT_BYTES) throw tooLarge(); // Includes JSON escaping.
    return result;
  } finally {
    await ctx.fiber.dispose();
  }
}

/** Read one native-bound Drawer conversation. Neither operation lists IDs or accepts caller-supplied history/paths. */
export async function handleSession(request, { directory, signal }) {
  const { operation, conversationId: id, accountId } = request ?? {};
  if (operation !== 'session_history_search' && operation !== 'session_project_transcript') throw new Error('不支持的会话历史操作');
  if (Object.keys(request).some(key => !fieldNames.includes(key) && !(key === 'query' && operation === 'session_history_search'))
    || typeof accountId !== 'string' || !/^[a-f0-9]{64}$/u.test(accountId)
    || typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > 160 || /[\u0000-\u001f\u007f]/u.test(id)) {
    throw new Error('无效的会话历史请求');
  }
  signal?.throwIfAborted();
  if (operation === 'session_history_search') {
    if (typeof request.query !== 'string' || !request.query.trim() || [...request.query].length > 128) {
      throw new Error('请输入 1 至 128 个字符的搜索词。');
    }
    return withLibrary(directory, db => searchHistory(db, id, accountId, request.query, signal));
  }
  const snapshot = await withLibrary(directory, db => readTranscript(db, id, accountId));
  signal?.throwIfAborted();
  return projectTranscript(id, snapshot);
}
