import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { useCanvasAgentRuntime } from './useCanvasAgentRuntime';

vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(invoke).mockReset(); });

it('reads only ordinary preferences from an upgraded profile and never sends local credentials back on save', async () => {
  const preferences = { apiModel: 'wallet-model', approvalMode: 'auto' as const, systemPrompt: 'User instructions', retainHistory: true };
  vi.stubGlobal('localStorage', { getItem: () => null });
  const oldSettings = {
    ...preferences, provider: 'codex', apiProvider: 'custom', apiBaseUrl: 'https://invalid.example',
    apiKey: 'local-test-value', apiHeaders: { Authorization: 'old-header' }, apiEditable: true, apiCredentialSource: 'user_settings',
  };
  vi.mocked(invoke).mockResolvedValue(oldSettings);
  let runtime!: ReturnType<typeof useCanvasAgentRuntime>;
  function Probe() {
    runtime = useCanvasAgentRuntime({ getContext: vi.fn(), executeTool: vi.fn() });
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  const loaded = await runtime.refreshSettings();
  expect(loaded).toMatchObject(preferences);
  expect(JSON.stringify(loaded)).not.toMatch(/invalid\.example|local-test-value|old-header|user_settings/);
  await runtime.saveSettings(oldSettings);
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ['agent_load_settings'], ['agent_save_settings', { input: preferences }],
  ]);
});
