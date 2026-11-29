import type { WorkbenchPanel } from '../../drawer/components/WorkbenchRail';

const modules = [
  'canvas', 'drawer', 'cmf', 'plugins', 'browser', 'notes', 'calendar', 'automation', 'tools', 'settings',
] as const satisfies readonly (WorkbenchPanel | 'settings')[];

export type ChatWorkbenchModule = typeof modules[number];

export const openAppModuleTool = {
  type: 'function' as const,
  function: {
    name: 'open_app_module',
    description: 'Open the requested module in Inspiration Harness. Use only when the user asks to see or open a module. Use open_chat_browser for a specific webpage.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['module'],
      properties: { module: { type: 'string', enum: [...modules] } },
    },
  },
};

export function readChatWorkbenchModule(value: unknown): ChatWorkbenchModule {
  const module = modules.find(candidate => candidate === value);
  if (!module) throw new Error('请选择软件支持的模块。');
  return module;
}
