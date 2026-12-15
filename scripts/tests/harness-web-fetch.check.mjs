import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('web_fetch formats public page receipts without re-fetching and sends valid Unicode across IPC', async t => {
  const staged = process.env.DRAWER_WEB_FETCH_RUNTIME;
  const host = resolve(staged || fileURLToPath(new URL('../../src-tauri/harness-host/', import.meta.url)));
  const profile = await mkdtemp(join(tmpdir(), 'drawer-web-fetch-'));
  t.after(async () => {
    assert.equal(dirname(profile), resolve(tmpdir()));
    await rm(profile, { recursive: true, maxRetries: 3 });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:SystemRoot|WINDIR|PATH|TEMP|TMP)$/iu.test(key)));
  // Both separators are legal literal JSON characters in the UTF-8 frame Rust sends.
  const separators = 'before\u2028middle\u2029after';
  const input = [
    { kind: 'html', content: '<html><head><style>hidden</style></head><body><h1>资料</h1><a href="/item">产品</a></body></html>' },
    { kind: 'text', content: separators },
    // Force each possible surrogate boundary as alpha.4 clips before adding its footer.
    { kind: 'text', content: '📷'.repeat(100_500) },
    { kind: 'text', content: 'x' + '📷'.repeat(100_500) },
  ].map((body, index) => JSON.stringify({
    id: String(index), operation: 'web_fetch', page: { url: 'https://example.org/docs', statusCode: 200, body, truncated: false },
  })).join('\n') + '\n';
  assert(input.includes(separators), 'exercise literal U+2028 and U+2029, not escaped JSON sequences');
  const output = execFileSync(staged ? join(host, 'node.exe') : process.execPath,
    ['--expose-internals', join(host, 'capabilities.mjs'), profile], {
      input, env: { ...env, DSH_HOME: profile }, cwd: profile, encoding: 'utf8', windowsHide: true,
      timeout: 25_000, maxBuffer: 2 * 1024 * 1024,
    });
  const replies = output.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(reply => reply.id), ['0', '1', '2', '3'], 'each LF-delimited request must receive one reply');
  const [html, separated, ...long] = replies.map(reply => reply.result);
  assert(separated.text.includes(separators), 'the full page must survive IPC with both separators intact');
  assert.equal(html.statusCode, 200);
  assert.equal(html.truncated, false);
  assert(html.text.includes('资料') && html.text.includes('[产品](/item)'));
  assert(!html.text.includes('hidden'));
  for (const page of long) {
    assert.equal(page.truncated, true);
    assert(page.text.length <= 200_000);
    assert(page.text.isWellFormed(), 'serde_json rejects unpaired surrogates in tool replies');
  }
});
