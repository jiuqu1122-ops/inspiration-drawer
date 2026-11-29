import { invoke } from '@tauri-apps/api/core';
export const projectTerminalTool = {
  type: 'function' as const,
  function: {
    name: 'project_terminal',
    description: 'Start and monitor a persistent interactive PowerShell terminal in the session working directory under the selected DSH execution scope. Use start to run a command; list to find live terminals; read to receive new output; send to write input (include a carriage return to submit it); stop to terminate. Use local_project for short commands with a final exit status. Stop completed interactive sessions you no longer need.',
    parameters: { type: 'object', additionalProperties: false, required: ['operation'], properties: {
      operation: { type: 'string', enum: ['start','list','read','send','stop'] },
      terminalId: { type: 'string', format: 'uuid' },
      command: { type: 'string' },
      text: { type: 'string', maxLength: 8192 },
      directory: { type: 'string' },
      offset: { type: 'integer', minimum: 0, description: 'Read lines starting this far back from the latest line.' },
      count: { type: 'integer', minimum: 1, description: 'Number of retained lines to read.' },
    } },
  },
};
export async function callProjectTerminal(conversationId: string, args: Record<string, unknown>, signal: AbortSignal) {
  signal.throwIfAborted();
  const operation = String(args.operation);
  const terminalId = operation === 'start' ? crypto.randomUUID() : args.terminalId;
  if (operation === 'start' && (typeof args.command !== 'string' || !args.command.trim() || /[\r\n\0]/u.test(args.command))) {
    throw new Error('请输入一行 PowerShell 命令。');
  }
  const receipt = await invoke('desktop_harness_capability', { conversationId, request: {
    operation: 'model_terminal_' + operation, terminalId, command: args.command, text: args.text, directory: args.directory,
    offset: args.offset, count: args.count,
  } });
  signal.throwIfAborted();
  return receipt;
}
