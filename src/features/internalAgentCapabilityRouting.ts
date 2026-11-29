import type { AgentProvider } from './agentModel';

type InternalAgentCapabilitySettings = {
  provider: AgentProvider;
  apiProvider: string;
  apiCredentialSource: string;
  apiModel: string;
};

export const resolvePromptOptimizationRouting = (_settings: InternalAgentCapabilitySettings) => ({
  usesCloudWallet: true,
  allowed: true,
  savedModel: undefined,
  usageContext: 'prompt_optimization' as const,
});
