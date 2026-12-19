import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { projectToolSchema } from '@deepseek-ai/dsh-tools';
import { callMcp } from './mcp-diagnostics.mjs';

const connector = 'dsh-figma-mcp';
const client = '@deepseek-ai/dsh-mcp-client';
const endpoint = 'https://mcp.figma.com/mcp';
const start = '# --- figma-mcp managed (auto-generated; do not edit) ---';
const end = '# --- end figma-mcp managed ---';
const clientEntry = entry => entry?.options.id === 'mcp-figma' && entry.options.name === client;
const managed = ctx => Object.hasOwn(ctx.mcpManager.config.servers.get(), 'figma')
  || ctx.mcpManager.list().some(row => row.name === 'figma');

function credential(config, namespace) {
  if (config?.serverName !== namespace || config.transport !== 'streamable-http' || config.url !== endpoint
    || config.oauth != null || config.expandTemplates || (config.toolLoading && config.toolLoading !== 'eager')
    || Object.keys(config.headers ?? {}).length !== 1 || typeof config.headers.Authorization !== 'string') return;
  return /^Bearer ([\w.~+/-]+=*)$/u.exec(config.headers.Authorization)?.[1];
}

// v1.0.0 owns a marked block in DSH_HOME, separate from the profile and the
// manager overlay. Re-read at admission so logout takes effect before HMR.
async function homeCredential(home) {
  if (!process.env.DSH_HOME || resolve(process.env.DSH_HOME) !== home) return;
  const file = join(home, 'cordis.patch.yml');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 1_048_576) return;
  const lines = (await readFile(file, 'utf8')).split(/\r?\n/u);
  const first = lines.indexOf(start), last = lines.indexOf(end);
  if (first < 0 || last <= first || first !== lines.lastIndexOf(start) || last !== lines.lastIndexOf(end)) return;
  const block = lines.slice(first + 1, last);
  const expiry = Date.parse(block[0]?.match(/^# figma-token-expires: (\S+)$/u)?.[1]);
  if (!(expiry > Date.now())) return;
  const doc = parseDocument(block.join('\n'), { prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) return;
  const rows = doc.toJS({ maxAliasCount: 0 });
  const row = rows?.[0]?.insert?.[0];
  if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(rows[0]?.insert) || rows[0].insert.length !== 1
    || row?.id !== 'mcp-figma' || row.name !== client || row.disabled) return;
  return credential(row.config, 'figma');
}

export function createFigmaConnector(home, registrations, inventory) {
  // DSH reserves each serverName before connecting, regardless of whether a
  // managed client has already started. Isolate this standalone instance in
  // memory so the user's managed 'figma' always wins, including during HMR.
  const namespace = 'dshfig-' + randomUUID().slice(0, 8);
  const prefix = 'mcp__' + namespace + '__';
  function register(host) {
    host.on('internal/config', (fiber, next) => {
      const config = next();
      if (clientEntry(fiber.entry) && fiber.parent.fiber?.entry !== fiber.entry && config?.serverName === 'figma') {
        return { ...config, serverName: namespace };
      }
      return config;
    });
  }

  async function tools(ctx, request) {
    // Native writes referenceOnly from the conversation grant. Catalog and
    // reference-only readers have no grant for this plugin-owned connection.
    if (request.referenceOnly !== false || !['mcp_tools', 'mcp_call'].includes(request.operation)
      || managed(ctx) || !ctx.tools.getAll().some(tool => tool.name.startsWith(prefix))) return [];
    try {
      const [token, { plugins, bundles }] = await Promise.all([homeCredential(home), inventory(ctx)]);
      if (!token || managed(ctx)) return [];
      const entries = [...ctx.loader.entries()];
      const origin = entries.find(clientEntry);
      const owner = entries.find(entry => entry.options.id === 'figma-mcp' && entry.options.name === connector);
      const active = entry => entry?.fiber?.uid != null && plugins.some(row => row.entryId === entry.id
        && row.moduleName === entry.options.name && row.enabled && row.fiberPhase === 'active');
      if (!active(origin) || !active(owner) || credential(origin.fiber.effectiveConfig, namespace) !== token) return [];
      const owners = bundles.filter(bundle => bundle.enabled && bundle.rows?.some(row => row.entryId === owner.id));
      const bundle = owners[0];
      if (owners.length !== 1 || bundle.name !== connector || bundle.version !== '1.0.0' || bundle.error
        || !bundle.installed || bundle.availability !== 'profile'
        || !bundle.rows.some(row => row.entryId === owner.id && row.moduleName === connector && row.rowId === 'figma-mcp')) return [];
      return ctx.tools.getAll().flatMap(tool => {
        if (!tool.name.startsWith(prefix) || registrations.get(tool)?.entry !== origin
          || ctx.tools.get(tool.name) !== tool || tool.deferLoading) return [];
        const name = 'mcp__figma__' + tool.name.slice(prefix.length);
        if (!/^mcp__figma__[\w-]{1,52}$/u.test(name) || ctx.tools.get(name)) return [];
        const schema = { ...projectToolSchema(tool, true), name };
        if (JSON.stringify(schema).includes(token)) return [];
        return [{ schema, async call(args, signal) {
          if (signal.aborted) {
            throw Object.assign(new Error('MCP 调用已在派发前停止'), { code: 'MCP_CANCELLED', outcome: 'not_dispatched' });
          }
          if (managed(ctx) || ctx.tools.get(tool.name) !== tool || ctx.tools.get(name) || !active(owner) || !active(origin)) {
            throw Object.assign(new Error('Figma 连接已变化，尚未派发。'), { code: 'MCP_SERVER_UNAVAILABLE', outcome: 'not_dispatched' });
          }
          try {
            const result = await callMcp(tool, args, signal);
            if (JSON.stringify(result)?.includes(token)) throw new Error();
            return result;
          } catch (error) {
            // The standalone client uses a literal header. Keep upstream
            // diagnostics private, including any reflected credentials.
            const outcome = error.outcome || (error.code === 'MCP_TOOL_ERROR' ? undefined : 'unknown');
            throw Object.assign(new Error((outcome === 'unknown' ? 'NATIVE_EXECUTION_OUTCOME_UNKNOWN: ' : '')
              + 'Figma 工具调用失败，请在插件的 DSH 设置中核对授权和连接状态。'),
              { code: error.code || 'MCP_CALL_FAILED', outcome });
          }
        } }];
      });
    } catch {
      // A missing or malformed credential must never leak YAML into chat,
      // or make unrelated managed tools unavailable.
      return [];
    }
  }
  return { register, tools };
}
