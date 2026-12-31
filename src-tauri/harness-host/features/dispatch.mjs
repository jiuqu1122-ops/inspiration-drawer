import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import routes from './routes.json' with { type: 'json' };

// These local product operations never boot the user plugin profile or the model
// adapter. Native and JS dispatch use the same exact allowlist, not tool-name prefixes.
const handlers = Object.freeze({
  automation: async () => (await import('./automation.mjs')).handleAutomation,
  'design-memory-graph': async () => (await import('./design-memory-graph.mjs')).handleDesignMemoryGraph,
  approval: async () => (await import('./approval.mjs')).handleApproval,
  planning: async () => (await import('./planning.mjs')).handlePlanning,
  session: async () => (await import('./session.mjs')).handleSession,
  interaction: async () => (await import('./interaction.mjs')).handleInteraction,
  jobs: async () => (await import('./jobs.mjs')).handleJobs,
  instructions: async () => (await import('./instructions.mjs')).handleInstructions,
  project: async () => (await import('./project-search.mjs')).handleProjectSearch,
  'change-selection': async () => (await import('./change-selection.mjs')).handleChangeSelection,
  office: async () => (await import('../dsh-file-product.mjs')).handleFileProduct,
  skill: async () => (await import('../dsh-skill-product.mjs')).handleProductSkill,
  'plugin-panel-replay': async () => (await import('./plugin-panel-replay.mjs')).replayPluginPanel,
  'plugin-draft': async () => (await import('./plugin-draft.mjs')).handlePluginDraft,
  'rhino-native-mcp': async () => (await import('./rhino-native-mcp.mjs')).handleRhinoNativeMcp,
});
export const hasLocalFeature = op => typeof op === 'string' && Object.hasOwn(routes, op);

export async function dispatchLocalFeature(request, dataDir, signal) {
  // Private Native pipe only: deliberately absent from routes/hasLocalFeature.
  const privateRhino = request.operation === 'rhino_native_mcp';
  if (!privateRhino && !hasLocalFeature(request.operation)) throw new Error('未注册的本地 Harness 操作');
  const {feature, scope} = privateRhino ? { feature: 'rhino-native-mcp', scope: 'conversation' } : routes[request.operation];
  const id = request.conversationId;
  if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > 160 || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error('本地操作缺少有效会话');
  const hasRoot = Object.hasOwn(request, 'root');
  const validRoot = typeof request.root === 'string' && !!request.root;
  if ((scope === 'project' && !validRoot) ||
      (scope === 'optional-project' && hasRoot && !validRoot) ||
      ((scope === 'conversation' || scope === 'automation' || scope === 'design-memory') && hasRoot)) throw new Error('无效的项目绑定');
  if (!Object.hasOwn(handlers, feature)) throw new Error('本地 Harness 能力不可用');
  const run = privateRhino && request.action === 'direct3dm'
    ? (await import('./rhino-direct-worker.mjs')).runDirect3dm
    : await handlers[feature]();
  const directory = join(dataDir, 'local-features', feature);
  const context = { signal, directory, conversationKey: createHash('sha256').update(id).digest('hex') };
  if (feature === 'office' && request.operation === 'product_office_execute') {
    // Host-owned state, never a path supplied by model arguments.
    context.privateRoot = dirname(dataDir);
    for (const name of ['result-directories.json', 'result-directories.backup.json']) {
      try {
        const locations = JSON.parse(await readFile(join(dirname(dataDir), name), 'utf8'));
        if (!locations || !(locations.current == null || typeof locations.current === 'string')
          || !Array.isArray(locations.previous ?? []) || !(locations.previous ?? []).every(path => typeof path === 'string')) continue;
        const officeDir = root => join(root, 'chat', 'office');
        context.delivery = locations.current ? officeDir(locations.current) : directory;
        context.priorDeliveries = (locations.previous ?? []).map(officeDir);
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
    }
  }
  const value = await run(request, context);
  if (request.operation === 'approval_review' && request.toolName === 'create_dsh_plugin') {
    const { recordPluginDraftApproval } = await import('./plugin-draft.mjs');
    if (!recordPluginDraftApproval(request, value) && value.outcome === 'allowed-once') throw new Error('这份插件草稿已过期，请重新发起。');
  }
  if (Buffer.byteLength(JSON.stringify(value ?? null)) > (privateRhino ? 16 : 2) * 1024 * 1024) throw new Error('本地操作结果超出大小限制');
  return value;
}
