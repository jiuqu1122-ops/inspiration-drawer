import { describe, expect, it } from 'vitest';
import { resolvePromptOptimizationRouting } from './internalAgentCapabilityRouting';

describe('prompt optimization routing', () => {
  it.each([
    ['codex', 'openai-compatible', 'user_settings'],
    ['openai-compatible', 'custom', 'user_settings'],
    ['codex', 'unmind-wallet', 'cloud_wallet'],
    ['openai-compatible', 'openai-compatible', 'cloud_wallet'],
    ['codex', 'unmind-wallet', 'user_settings'],
  ] as const)(
    'uses the server binding for %s regardless of persisted provider',
    (provider, apiProvider, apiCredentialSource) => {
      const settings = Object.freeze({
        provider,
        apiProvider,
        apiCredentialSource,
        apiModel: 'stale-local-model',
      });

      expect(resolvePromptOptimizationRouting(settings)).toEqual({
        usesCloudWallet: true,
        allowed: true,
        savedModel: undefined,
        usageContext: 'prompt_optimization',
      });
      expect(settings.provider).toBe(provider);
    },
  );

});
