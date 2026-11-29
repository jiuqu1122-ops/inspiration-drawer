import Loader from '@deepseek-ai/cordis-plugin-loader';
import AgentPreset from '@deepseek-ai/dsh-agent-preset';
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry';

export const ROOT_PRESET = 'standard';
const CHILD_PRESET = 'analysis';

const row = (pkg, config) => ({ name: import.meta.resolve(`@deepseek-ai/${pkg}`), config });

export async function installTurnPresets(ctx, team) {
  await ctx.plugin(Loader);
  await ctx.plugin(AgentPresetRegistry, { default: ROOT_PRESET });
  await ctx.plugin(AgentPreset, { id: CHILD_PRESET, name: 'Analysis', plugins: [] });
  await ctx.plugin(AgentPreset, {
    id: ROOT_PRESET,
    name: 'Standard',
    plugins: [
      row('dsh-tool-subagent', {
        provider: 'spawn', toolName: 'subagent', maxDepth: 1,
        agentPreset: CHILD_PRESET, allowedAgentPresets: [CHILD_PRESET],
      }),
      row('dsh-tool-subagent', { provider: 'fork', toolName: 'fork_subagent', maxDepth: 1 }),
      row('dsh-tool-subagent-control', {}),
      ...(team ? [row('dsh-tool-agent-team', {})] : []),
    ],
  });
  for (const preset of await ctx.agentPresets.list()) {
    if (preset.broken) throw new Error(`Drawer preset ${preset.id} could not activate`);
  }
}

export async function mountRootPreset(ctx, scope) {
  await ctx.agentPresets.mount(scope, ROOT_PRESET);
}
