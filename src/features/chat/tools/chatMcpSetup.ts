import { invoke } from '@tauri-apps/api/core';
import { desktopMcpSetupGuidance } from '../runtime/desktopChatInstructions';

export const connectMcpTool = {
  type: 'function' as const, function: {
    name: 'connect_mcp_server',
    description: 'Connect a user-requested MCP server in Drawer with Full access. Prefer preset figma or keyshot. Otherwise supply the exact trusted HTTP URL or the already installed local program with separate arguments. No credentials. Existing entries are only probed, never overwritten. A successful probe verifies tool discovery, not an open document or an account login.',
    parameters: {
      type: 'object', required: ['name'], additionalProperties: false,
      properties: {
        name: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,32}$' },
        preset: { type: 'string', enum: ['figma', 'keyshot'] },
        url: { type: 'string' }, command: { type: 'string' }, args: { type: 'array', items: { type: 'string' } },
      },
    },
  },
};

export function connectMcpServer(conversationId: string, userText: string, args: Record<string, unknown>) {
  if (!desktopMcpSetupGuidance(userText)) throw new Error('仅在用户要求接入 MCP 时可添加服务。');
  if (!conversationId || !/^[\w-]{1,32}$/.test(typeof args.name === 'string' ? args.name : '')
    || Object.keys(args).some(key => !Object.prototype.hasOwnProperty.call(connectMcpTool.function.parameters.properties, key))) {
    throw new Error('请核对 MCP 名称和连接参数。');
  }
  return invoke('desktop_harness_capability', { conversationId, request: { operation: 'mcp_connect', args } });
}
