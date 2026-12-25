import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleSession } from '../../src-tauri/harness-host/features/session.mjs';

const modules = createRequire(new URL('../../src-tauri/harness-host/features/session.mjs', import.meta.url));
const id = "旧会话/'007";
const owner = 'a'.repeat(64);
const search = (conversationId, query, accountId = owner) => ({ operation: 'session_history_search', conversationId, query, accountId });
const project = (conversationId, accountId = owner) => ({ operation: 'session_project_transcript', conversationId, accountId });

// The authoritative Drawer columns, not an upstream JSONL or a prebuilt query index.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'drawer-session-smoke-'));
  const directory = join(root, 'harness', 'local-features', 'session');
  const path = join(root, 'library.db');
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true });
    rmdirSync(root); // Unexpected extra files (a profile, secondary ledger, etc.) must fail the smoke.
  });
  db.exec(`CREATE TABLE chat_conversations (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, archived INTEGER, account_key TEXT);
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, status TEXT, content TEXT, created_at INTEGER, metadata_json TEXT);
    CREATE INDEX by_chat ON chat_messages (conversation_id, created_at DESC, id DESC);`);
  const insertChat = db.prepare('INSERT INTO chat_conversations VALUES (?, ?, 1, ?, ?)');
  const insertMessage = db.prepare('INSERT INTO chat_messages VALUES (?, ?, ?, ?, ?, ?, ?)');
  const chat = (key = id, title = '玻璃工艺', archived = 0, account = owner) => insertChat.run(key, title, archived, account);
  const message = (key, time, role, text, owner = id, status = 'completed') =>
    insertMessage.run(key, owner, role, status, text, time, '{"reasoning":"非公开的推理"}');
  return { root, directory, path, db, chat, message, run: request => handleSession(request, { directory }) };
}

test('pinned real Cordis Store + Projection fold persisted IDs, title, and the ordered public message surface offline', async t => {
  for (const name of ['dsh-session', 'dsh-session-store', 'dsh-session-data', 'dsh-session-projection', 'dsh-session-title', 'dsh-session-query']) {
    assert.equal(modules(`@deepseek-ai/${name}/package.json`).version, '0.2.3-alpha.4');
  }
  assert.equal(modules('@deepseek-ai/cordis/package.json').version, '4.2.0-alpha.3');
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network request'));
  const socket = t.mock.method(Socket.prototype, 'connect', () => assert.fail('unexpected connection'));
  const f = fixture(t);
  f.chat(); f.chat('other');
  f.message('m-04', 99, 'assistant', '最后一条', id, 'cancelled');
  f.message('m-02', 42, 'assistant', '  仍保留缩进\n[MiXeD]\t\n大小写 🪴');
  f.message('m-01', 42, 'user', '我的第一句');
  f.message('m-03', 43, 'tool', '隐藏工具内容'); f.message('m-sys', 0, 'system', '隐藏系统提示');
  f.message('m-toolonly', 66, 'assistant', ''); f.message('other-1', 78, 'user', '另一会话私有', 'other');
  const digest = () => createHash('sha256').update(readFileSync(f.path)).digest('hex');
  const before = digest();
  assert.deepEqual(await f.run({ ...project(id), id: 'stdio-1' }), {
    conversationId: id, title: '玻璃工艺', messages: [
      { id: 'm-01', role: 'user', text: '我的第一句', status: 'completed' },
      { id: 'm-02', role: 'assistant', text: '  仍保留缩进\n[MiXeD]\t\n大小写 🪴', status: 'completed' },
      { id: 'm-04', role: 'assistant', text: '最后一条', status: 'cancelled' },
    ],
  });
  // Hits beyond the opening line, case-/whitespace-flexible *literal* matching and no prose in search replies.
  for (const term of ['工艺', '第一句', '[mixed] 大小写', '最后一条', '🪴']) assert.deepEqual(await f.run(search(id, term)), { matched: true });
  for (const term of ['.*', '非公开的推理', '隐藏系统提示', '隐藏工具内容', '另一会话私有']) assert.deepEqual(await f.run(search(id, term)), { matched: false });
  assert.equal(digest(), before);
  assert.deepEqual(readdirSync(f.root), ['library.db']);
  assert.equal(fetch.mock.callCount(), 0); assert.equal(socket.mock.callCount(), 0);
});

test('history and transcript stay within one account on a shared device', async t => {
  const f = fixture(t), other = 'b'.repeat(64);
  f.chat();
  f.chat('second', '第二个账号', 0, other);
  f.chat('old', '未归属', 0, null);
  f.message('m1', 1, 'user', '账号一正文');
  f.message('m2', 2, 'user', '账号二正文', 'second');
  f.message('m3', 3, 'user', '旧版正文', 'old');
  for (const [conversation, account, title] of [
    [id, other, '玻璃工艺'], ['second', owner, '第二个账号'], ['old', owner, '未归属'], ['old', other, '未归属'],
  ]) {
    for (const query of [title, '正文']) assert.deepEqual(await f.run(search(conversation, query, account)), { matched: false });
    await assert.rejects(f.run(project(conversation, account)), /不在可读取/);
  }
  assert.deepEqual(await f.run(search('second', '正文', other)), { matched: true });
  assert.equal((await f.run(project('second', other))).messages[0].text, '账号二正文');
  for (const accountId of [undefined, null, '']) {
    await assert.rejects(f.run({ ...project(id), accountId }), /无效/);
    await assert.rejects(f.run({ ...search(id, '正文'), accountId }), /无效/);
  }
});

test('reads current SQLite commits including WAL changes, no projected corpus shared across requests or profiles', async t => {
  const f = fixture(t), other = fixture(t);
  f.db.exec('PRAGMA journal_mode=WAL');
  f.chat(id, '旧名'); other.chat(id, '另一档案');
  f.message('m', 1, 'assistant', '旧回复');
  assert.deepEqual(await f.run(search(id, '旧回复')), { matched: true });
  f.db.prepare('UPDATE chat_messages SET content = ? WHERE id = ?').run('修改后的回复', 'm');
  f.db.prepare('UPDATE chat_conversations SET title = ? WHERE id = ?').run('新名', id);
  const [here, there] = await Promise.all([f.run(project(id)), other.run(project(id))]);
  assert.equal(here.title, '新名'); assert.equal(here.messages[0].text, '修改后的回复');
  assert.equal(there.title, '另一档案'); assert.deepEqual(there.messages, []);
  assert.deepEqual(await f.run(search(id, '旧回复')), { matched: false });
  f.db.prepare('DELETE FROM chat_conversations WHERE id = ?').run(id);
  await assert.rejects(f.run(project(id)), /不在可读取/);
});

test('no unbound browse, archive/Rhino reads, caller-supplied DB, write op or implicit DB creation', async t => {
  const f = fixture(t);
  for (const [key, title, archived] of [['archive', '归档', 1], ['rhino-chat-conversation-1', '私有', 0], ['legacy', 'Rhino 对话 5', 0]]) {
    f.chat(key, title, archived); f.message(`m-${key}`, 0, 'user', '只在此处', key);
    assert.deepEqual(await f.run(search(key, '只在此处')), { matched: false });
    await assert.rejects(f.run(project(key)), /不在可读取/);
  }
  for (const request of [{ operation: 'session_list' }, project('  '), project('x'.repeat(161)),
    { ...search(id, 'a'), conversationIds: ['another'] }, { ...project(id), directory: f.path },
    { ...project(id), messages: [] }, search(id, '   '), search(id, '字'.repeat(129))]) {
    await assert.rejects(f.run(request));
  }
  await assert.rejects(handleSession(project(id), { directory: f.root }), /位置无效/);
  const absent = join(f.root, 'absent', 'harness', 'local-features', 'session');
  await assert.rejects(handleSession(project(id), { directory: absent }), /无法读取/);
  assert.equal(existsSync(join(f.root, 'absent')), false);
});

test('limits rows, UTF-8 bytes, and serialized/escaped size without silently exporting a prefix', async t => {
  const f = fixture(t); f.chat();
  f.db.exec('BEGIN');
  for (let i = 0; i < 512; i++) f.message(`m${i}`, i, 'user', '一');
  f.db.exec('COMMIT');
  assert.equal((await f.run(project(id))).messages.length, 512);
  f.message('extra', 513, 'user', '第513条仅供搜索');
  await assert.rejects(f.run(project(id)), /完整会话日志/);
  assert.deepEqual(await f.run(search(id, '513条')), { matched: true });
  f.db.exec('DELETE FROM chat_messages');
  f.message('one', 1, 'assistant', '🙂'.repeat(49153));
  await assert.rejects(f.run(project(id)), /192 KiB/);
  f.db.prepare('UPDATE chat_messages SET content = ?').run('\u0001'.repeat(33000));
  await assert.rejects(f.run(project(id)), /192 KiB/);
});

// Exercise the real JSON-line whitelist/dispatcher as well as the feature itself. No writable filesystem grant.
test('offline features-host dispatches both UI operations with real packages in a write-denied process', { timeout: 15_000 }, async t => {
  const f = fixture(t); f.chat(); f.message('m-original', 7, 'user', '仅当前会话');
  const host = fileURLToPath(new URL('../../src-tauri/harness-host/features-host.mjs', import.meta.url));
  const noConnections = "import {Socket} from 'node:net'; globalThis.fetch = Socket.prototype.connect = () => { throw Error('network disabled in smoke') };";
  const child = spawn(process.execPath, ['--permission', '--allow-fs-read=*', '--import',
    `data:text/javascript,${encodeURIComponent(noConnections)}`, host, join(f.root, 'harness')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot || '', DSH_HOME: join(f.root, 'harness') },
  });
  t.after(() => child.kill());
  const exited = once(child, 'exit');
  let err = '';
  child.stderr.setEncoding('utf8').on('data', text => { err += text; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const call = async request => {
    child.stdin.write(JSON.stringify(request) + '\n');
    const reply = await lines.next();
    assert.equal(reply.done, false, err || 'sidecar exited without a reply');
    const frame = JSON.parse(reply.value);
    assert.equal(frame.id, request.id);
    return frame;
  };
  assert.deepEqual(await call({ id: '1', ...search(id, '会话') }), { id: '1', result: { matched: true } });
  const frame = await call({ id: '2', ...project(id) });
  assert.equal(frame.error, undefined);
  assert.deepEqual(frame.result.messages, [{ id: 'm-original', role: 'user', status: 'completed', text: '仅当前会话' }]);
  assert.equal(frame.result.conversationId, id);
  assert.ok((await call({ id: '3', ...project(id), operation: 'session_list' })).error);
  child.stdin.end();
  assert.equal((await exited)[0], 0, err);
  assert.equal(existsSync(join(f.root, 'harness')), false);
});
