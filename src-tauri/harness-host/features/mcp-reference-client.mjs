import { registerHooks } from 'node:module';

export { referenceServerConfigured } from './mcp-reference-transport.mjs';

// These two endpoints advertise tools.listChanged, but while subscriptions/listen
// is open, tools/list returns 503 server_busy. DSH alpha.4 has no per-server
// setting for this. Omit only the optional listener, keeping discovery, listing
// on every connection, tool calls and the normal reconnect policy intact.
// Limit the hook to the pinned bridge's first import. Never edit the installed
// package or change the shared MCP SDK (also used by other connectors).
const bridge = import.meta.resolve('@deepseek-ai/dsh-mcp-client');
const adapter = import.meta.resolve('./mcp-reference-transport.mjs');
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== bridge) return loaded;
    const source = Buffer.from(loaded.source).toString('utf8');
    const listener = 'listChanged: { tools: {';
    const transport = 'function createTransport(config, fetch, authProvider) {';
    if ([listener, transport].some(key => source.split(key).length !== 2)) {
      process.emitWarning('DSH MCP client changed; review the CMF and ColorKit transport adapter.');
      return loaded;
    }
    const imports = `import { referenceServerConfigured, queuedReferenceFetch } from ${JSON.stringify(adapter)};\n`;
    const matches = 'referenceServerConfigured(config, config.serverName)';
    return { ...loaded, source: imports + source
      .replace(listener, `listChanged: ${matches} ? undefined : { tools: {`)
      .replace(transport, `${transport}\n if (${matches}) fetch = queuedReferenceFetch(fetch);`) };
  },
});
let client;
try { client = await import('@deepseek-ai/dsh-mcp-client'); }
finally { hooks.deregister(); }
export const McpClientConfig = client.Config;
