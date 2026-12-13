import Loader from '@deepseek-ai/cordis-plugin-loader';
import AgentPreset from '@deepseek-ai/dsh-agent-preset';
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry';

export const ROOT_PRESET = 'standard';
const CHILD_PRESET = 'analysis';
export const CHILD_PRESETS = Object.freeze([
  { id:'analysis', name:'Analysis', description:'Analyze evidence, assumptions and tradeoffs.' },
  { id:'reviewer', name:'Independent review', description:'Find concrete correctness failures and missing verification.' },
  { id:'planner', name:'Planning', description:'Produce a bounded plan with dependencies and acceptance checks.' },
  { id:'researcher', name:'Evidence research', description:'Check sources and identify evidence gaps.' },
  { id:'implementer', name:'Implementation', description:'Prepare an isolated draft for the parent to integrate.' },
]);

const row = (pkg, config) => ({ name: import.meta.resolve(`@deepseek-ai/${pkg}`), config });

export async function installTurnPresets(ctx, team) {
  await ctx.plugin(Loader);
  await ctx.plugin(AgentPresetRegistry, { default: ROOT_PRESET });
  // The native wallet boundary supplies the authoritative professional persona.
  // The child workspace is attached per authorized session, outside the preset.
  for (const preset of CHILD_PRESETS) await ctx.plugin(AgentPreset, { ...preset, plugins: [] });
  await ctx.plugin(AgentPreset, {
    id: ROOT_PRESET,
    name: 'Standard',
    plugins: [
      row('dsh-tool-subagent', {
        provider: 'spawn', toolName: 'subagent', maxDepth: 1,
        agentPreset: CHILD_PRESET, allowedAgentPresets: CHILD_PRESETS.map(preset => preset.id),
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
