import { invoke } from '@tauri-apps/api/core';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { CREATE_DSH_PLUGIN, validateChatPluginDraft } from './chatPluginDraft';

export const TEST_PLUGIN_PANEL = 'test_plugin_panel';
export const testPluginPanelTool = { type: 'function' as const, function: {
  name: TEST_PLUGIN_PANEL,
  description: 'Reproduce bugs in a saved panel from this conversation in an isolated offline browser. First call without edits. A failed step includes the browser exception and source excerpt. Use inspect for nearby source, then submit unique literal replacements in edits and replay. Only a modified passing draft can be submitted to create_dsh_plugin using panel.source="@tested-panel".',
  parameters: { type: 'object', additionalProperties: false, properties: {
    name: { type: 'string', description: 'Optional exact package name within this conversation.' },
    inspect: { type: 'string', maxLength: 300, description: 'Show source around this literal.' },
    edits: { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false, required: ['find','replace'],
      properties: { find: { type: 'string', minLength: 1, maxLength: 6000 }, replace: { type: 'string', maxLength: 9000 } } } },
  } },
} };
type Draft = ReturnType<typeof validateChatPluginDraft>;
type Result = { passed: boolean; steps: string[]; failedStep?: string; message?: string; line?: number; excerpt?: string };

export function detachedPanelEdits(calls: readonly ChatToolCall[]) {
  const header = calls[calls.length - 2], tail = calls[calls.length - 1];
  if (!header || !tail || header.toolName !== TEST_PLUGIN_PANEL || header.argumentsJson.trim() !== '{}'
    || tail.toolName !== 'tool' || header.messageId !== tail.messageId || tail.argumentsJson.length > 96000
    || ![header, tail].every(c => ['pending','error'].includes(c.status))) return;
  const round = /^dsh-r(\d+)-t2-/.exec(tail.id)?.[1];
  if (!round || !header.id.startsWith('dsh-r' + round + '-t1-')) return;
  try {
    const args = JSON.parse(tail.argumentsJson);
    if (Object.keys(args).some(k => !['name','edits'].includes(k)) || !Array.isArray(args.edits)
      || !args.edits.length || args.edits.length > 16 || !args.edits.every((e: {find?:unknown; replace?:unknown}) =>
        e && typeof e.find === 'string' && e.find && e.find.length <= 6000 && typeof e.replace === 'string' && e.replace.length <= 9000)) return;
    if (!calls.slice(0,-2).some(c => c.messageId === header.messageId && c.toolName === TEST_PLUGIN_PANEL
      && c.status === 'completed' && JSON.parse(c.resultJson || '{}').passed === false)) return;
    return tail;
  } catch { return; }
}

export class ChatPluginReplay {
  private draft?: Draft;
  private baseline = '';
  private version = '';
  private tested = false;
  private replayed = false;
  private requiredSteps: string[] = [];

  async run(args: Record<string, unknown>, conversationId: string, history: readonly ChatMessage[], signal: AbortSignal) {
    const name = typeof args.name === 'string' ? args.name : '';
    if (!this.draft || (name && name !== this.draft.name)) {
      const saved = history.filter(m => m.conversationId === conversationId && m.role === 'assistant')
        .flatMap(m => m.toolCalls).reverse().find(call => {
          if (call.toolName !== CREATE_DSH_PLUGIN || call.status !== 'completed') return false;
          try { const r = JSON.parse(call.resultJson || '{}'); return r.saved === true && r.panelTitle && (!name || name === r.name); }
          catch { return false; }
        });
      if (!saved) throw Error('本对话里没有匹配的已保存插件界面。请在生成该插件的对话中复测。');
      this.draft = validateChatPluginDraft(JSON.parse(saved.argumentsJson));
      this.version = String(JSON.parse(saved.resultJson!).version);
      this.baseline = this.draft.panel!.source.replace(/\r\n/g, '\n');
      this.draft.panel!.source = this.baseline;
      this.tested = false;
      this.replayed = false;
      this.requiredSteps = [];
    }
    const draft = this.draft, panel = draft.panel!;
    if (typeof args.inspect === 'string' && args.inspect) {
      const index = panel.source.indexOf(args.inspect);
      return { name: draft.name, excerpt: index < 0 ? null : panel.source.slice(Math.max(0,index-600), index+1500) };
    }
    let source = panel.source;
    if (Array.isArray(args.edits) && args.edits.length) {
      if (!this.replayed) throw Error('请先省略 edits 复测原始界面，再根据复现结果修改。');
      for (const edit of args.edits) {
        if (!edit || typeof edit.find !== 'string' || !edit.find || typeof edit.replace !== 'string') throw Error('每处修改需要明确的 find 和 replace。');
        const at = source.indexOf(edit.find);
        if (at < 0 || source.indexOf(edit.find, at+1) >= 0) throw Error('没有唯一匹配该处修改。用 inspect 核对上下文后重试。');
        source = source.slice(0,at) + edit.replace + source.slice(at + edit.find.length);
      }
      validateChatPluginDraft({ ...draft, panel: { ...panel, source } });
    }
    signal.throwIfAborted();
    this.tested = false;
    const result = await invoke<Result>('desktop_harness_capability', { conversationId, request: { operation: 'plugin_panel_replay', source } });
    signal.throwIfAborted();
    if (!this.replayed) this.requiredSteps = [...result.steps, ...(result.failedStep ? [result.failedStep] : [])];
    this.replayed = true;
    panel.source = source;
    if (result.passed) {
      let start = 0;
      for (const step of this.requiredSteps) {
        const position = result.steps.indexOf(step, start);
        if (position < 0) return { passed: false, failedStep: step, steps: result.steps,
          message: '修改后的界面未能重复原操作。保留原控件和交互后再复测。' };
        start = position + 1;
      }
    }
    this.tested = result.passed && source !== this.baseline;
    return { name: draft.name, title: panel.title, description: draft.description, ...result,
      ...(this.tested ? { sourceRef: '@tested-panel' } : {}) };
  }
  resolve(args: Record<string, unknown>) {
    if ((args.panel as {source?:unknown} | undefined)?.source !== '@tested-panel') return args;
    if (!this.tested || !this.draft?.panel || this.draft.name !== args.name) throw Error('本轮没有已修改且复测通过的同名插件。');
    return { ...this.draft, panel: { ...this.draft.panel, revisionOf: this.version } };
  }
}
