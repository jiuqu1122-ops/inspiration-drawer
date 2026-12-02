import type { ChatToolCall } from '../model/chatTypes';

export const STAGE_PLUGIN_PANEL = 'stage_plugin_panel';
export const stagePluginPanelTool = {
  type: 'function' as const, function: {
    name: STAGE_PLUGIN_PANEL,
    description: 'Write one section of a long plugin panel draft for this task. This only records source text. Start at part 1 with function Panel({ React, openChatDraft }) {. Send subsequent parts in separate rounds, ending the last part with }. Send a part again to replace it. After all parts are recorded call create_dsh_plugin with the same name, description, and panel {title, source:"@staged-panel:N"} where N is the number of parts. The normal user confirmation is still required.',
    parameters: { type: 'object', additionalProperties: false, required: ['name', 'part', 'source'], properties: {
      name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,47}$' },
      part: { type: 'integer', minimum: 1, maximum: 48 },
      source: { type: 'string', minLength: 1, maxLength: 96000, description: 'Aim for 1500–3500 characters per model round. The entire panel may be up to 96000 characters and 128000 UTF-8 bytes.' },
    } },
  },
};

export class PluginPanelParts {
  private name = '';
  private parts: string[] = [];

  record(args: Record<string, unknown>) {
    const { name, part, source } = args;
    if (Object.keys(args).length !== 3 || typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{1,47}$/.test(name)
      || typeof part !== 'number' || !Number.isInteger(part) || part < 1 || part > 48
      || typeof source !== 'string' || !source.trim() || source.length > 96000 || source.includes('\0')) {
      throw new Error('每段须包含包名 name、从 1 开始的段号 part 和非空源码 source。');
    }
    if (this.name && name !== this.name) throw new Error('请沿用当前插件草稿的包名。');
    if (part > this.parts.length + 1) throw new Error('下一段应为第 ' + (this.parts.length + 1) + ' 段。');
    const next = this.parts.slice();
    next[part - 1] = source;
    const full = next.join('\n');
    if (full.length > 96000 || new TextEncoder().encode(full).length > 128000) throw new Error('插件界面源码已超过总长度上限。');
    this.name = name;
    this.parts = next;
    return { recorded: true, name, part, count: next.length, saved: false };
  }

  restore(calls: readonly ChatToolCall[]) {
    if (this.parts.length) return;
    for (const call of calls) {
      if (call.toolName !== STAGE_PLUGIN_PANEL || call.status !== 'completed') continue;
      try {
        if (JSON.parse(call.resultJson || '{}').recorded === true) this.record(JSON.parse(call.argumentsJson));
      } catch { /* Invalid historical parts cannot authorize saving a draft. */ }
    }
  }

  get count() { return this.parts.length; }
  get packageName() { return this.name; }

  resolve(args: Record<string, unknown>) {
    const panel = args.panel as { source?: unknown } | undefined;
    if (typeof panel?.source !== 'string' || !panel.source.startsWith('@staged-panel:')) return args;
    if (!this.count || args.name !== this.name || panel.source !== '@staged-panel:' + this.count) {
      throw new Error('没有匹配包名和段数的已记录界面草稿。');
    }
    return { ...args, panel: { ...panel, source: this.parts.join('\n') } };
  }
}
