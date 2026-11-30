import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { runProfile } from '@deepseek-ai/dsh/profile-boot';
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

const provider = 'drawer-wallet';
const controllerServices = {
  session: 'sessionController', workspace: 'workspaceController', workspaceFiles: 'workspaceFiles',
  settings: 'settingsController', job: 'jobController', terminal: 'terminalController',
  gateway: 'typertGateway', plugins: 'pluginManager',
};
const requests = new Map();
let models = [];
let writeFrame;

function requestNative(operation, payload, signal) {
  signal?.throwIfAborted();
  if (!writeFrame || requests.size >= 8) throw new Error('钱包工作台请求过多，请稍后再试。');
  const id = randomUUID().replaceAll('-', '');
  return new Promise((resolve, reject) => {
    const cancel = () => {
      requests.delete(id);
      writeFrame({ type: 'cancel', id });
      reject(signal.reason);
    };
    requests.set(id, response => {
      signal?.removeEventListener('abort', cancel);
      if (typeof response.error === 'string') reject(new Error(response.error));
      else resolve(response.result);
    });
    signal?.addEventListener('abort', cancel, { once: true });
    writeFrame({ type: 'request', id, operation, payload });
  });
}

export function walletChatPayload(options) {
  const messages = options.system ? [{ role: 'system', content: options.system }] : [];
  for (const message of options.messages) {
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (blocks.some(block => block.type === 'image')) throw new Error('当前钱包工作台使用文字模型，请先在灵感抽屉中分析图片。');
    const calls = blocks.filter(block => block.type === 'tool-call').map(block => ({
      id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments },
    }));
    switch (message.role) {
      case 'assistant':
        if (text || calls.length) messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
        break;
      case 'tool':
        messages.push({ role: 'tool', tool_call_id: message.toolCallId, content: text });
        break;
      case 'developer':
      case 'system':
      case 'user':
        if (text) messages.push({ role: message.role === 'developer' ? 'system' : message.role, content: text });
        break;
    }
  }
  return {
    model: options.model,
    messages,
    tools: options.tools?.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })) ?? [],
  };
}

class DrawerWalletAdapter extends LlmAdapter {
  providerInfo(id) { return { id, name: '灵感抽屉钱包' }; }
  async listModels() { return models.map(id => ({ id, name: id, provider, inputModalities: ['text'] })); }

  async *stream(options) {
    const result = await requestNative('chat', walletChatPayload(options), options.signal);
    let index = 0;
    for (const [type, text] of [['reasoning', result.reasoning], ['text', result.content]]) {
      if (!text) continue;
      yield { type: 'block-start', index, blockType: type };
      yield { type: `${type}-delta`, index, text };
      yield { type: 'block-end', index: index++, block: { type, text } };
    }
    for (const { id, name, arguments: args } of result.toolCalls) {
      yield { type: 'block-start', index, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args };
      yield { type: 'block-end', index: index++, block: { type: 'tool-call', id, name, arguments: args } };
    }
    const usage = result.usage;
    const cached = usage?.cacheReadTokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const input = usage?.inputTokens ?? ((usage?.prompt_tokens ?? usage?.input_tokens) - cached);
    const output = usage?.outputTokens ?? usage?.completion_tokens ?? usage?.output_tokens;
    if ([input, output, cached].every(value => Number.isSafeInteger(value) && value >= 0)) {
      yield { type: 'usage', usage: { inputTokens: input, outputTokens: output, cacheReadTokens: cached } };
    }
    yield { type: 'finish', reason: { kind: result.toolCalls.length ? 'tool-calls' : result.finishReason === 'length' ? 'length' : 'stop' } };
  }
}

export const name = 'drawer-wallet-workbench';
export const inject = ['llm', 'web'];

export function apply(ctx) {
  const model = ctx.llm.registerAdapter([provider], new DrawerWalletAdapter());
  const search = ctx.web.registerSearchProvider({
    id: provider, title: '灵感抽屉钱包 · 联网搜索', available: () => true,
    search: ({ query, maxResults }, signal) => requestNative('search', { query, maxResults }, signal),
  });
  const fetch = ctx.web.registerFetchProvider({
    id: provider, title: '灵感抽屉 · 公开网页读取', available: () => true,
    fetch: ({ url }, signal) => requestNative('fetch', { url }, signal),
  });
  ctx.effect(() => () => { fetch(); search(); model(); });
}

async function main() {
  writeFrame = frame => process.stdout.write(`${JSON.stringify(frame)}\n`);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const initial = await new Promise((resolve, reject) => {
    input.once('line', resolve);
    input.once('close', () => reject(new Error('启动连接已关闭。')));
  });
  const { models: available } = JSON.parse(initial);
  if (!Array.isArray(available) || !available.length || available.some(id => typeof id !== 'string')) {
    throw new Error('钱包暂无可用聊天模型。');
  }
  models = available;
  input.on('line', line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame.type !== 'response') return;
    const receive = requests.get(frame.id);
    requests.delete(frame.id);
    receive?.(frame);
  });
  input.on('close', () => process.exit(0));
  const runtime = dirname(fileURLToPath(import.meta.url));
  const overlay = join(process.env.DSH_HOME, 'drawer-wallet-workbench.patch.yml');
  const disabled = ['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'llm-retry', 'deepseek-auth',
    'session-log-deepseek', 'session-telemetry-otel', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http'];
  await writeFile(overlay, JSON.stringify([
    ...disabled.map(id => ({ id, disabled: true })),
    { id: 'agent-default-model', config: { provider, model: models[0] } },
    { id: 'web', config: { searchProvider: provider, fetchProvider: provider } },
    { id: 'tool-web', disabled: false, config: { fetch: true, searchTimeoutMs: 60000 } },
    { id: 'web-runtime', config: { surfaceContext: false, printUrl: false, openBrowser: false } },
    { insert: [{ id: 'drawer-wallet-workbench', name: import.meta.url }] },
  ]));
  const { ctx } = await runProfile({
    environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
    profile: 'web', patchFiles: [overlay], args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
    packageManager: { command: process.execPath, args: [join(runtime, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')],
      env: { npm_config_ignore_scripts: 'true' } },
  });
  await ctx.workspaceRegistry.initializeDefault(async () => process.cwd());
  const entries = [];
  ctx.emit(ctx.webServer, 'webserver/entry-url', ctx.webServer.getOrigin(), entries);
  const entry = entries.find(item => item.open && item.label === 'dsh web');
  if (!entry) throw new Error('DSH Web 未生成安全的登录入口。');
  const services = Object.entries(controllerServices).filter(([, key]) => ctx.get(key)).map(([name]) => name);
  writeFrame({ type: 'ready', url: entry.url, services });
}

if (import.meta.main) {
  console.log = (...args) => console.error(...args);
  // The profile imports this module to activate the adapter during startup.
  void main().catch(error => {
    writeFrame?.({ type: 'failed', error: String(error.message).slice(0, 1000) });
    process.exit(1);
  });
}
