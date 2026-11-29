import { ToolInputIssue } from '../../toolInputIssue';
import { defaultAutomationTimeZone, type AutomationSpec } from '../../drawer/drawerAutomation';

export const SCHEDULE_CREATE = 'schedule_create';
export const SCHEDULE_LIST = 'schedule_list';
const timingKinds = ['at', 'every', 'daily', 'weekly', 'cron'] as const;

export const scheduleCreateTool = { type: 'function' as const, function: {
  name: SCHEDULE_CREATE,
  description: 'Create a desktop automation under the current session permission. Use only when the user asks to run a task at a future time or on a schedule. Choose current to preserve the existing conversation and its attached workspace. Use ISO weekdays (1 Monday, 7 Sunday) and local HH:mm. Use explicit IANA timeZone if the user specified a zone.',
  parameters: { type: 'object', additionalProperties: false, required: ['title', 'prompt', 'kind', 'target'], properties: {
    title: { type: 'string', minLength: 1, maxLength: 120 },
    prompt: { type: 'string', minLength: 1, maxLength: 8000 },
    kind: { type: 'string', enum: timingKinds },
    target: { type: 'string', enum: ['reuse', 'new', 'current'] },
    date: { type: 'string', description: 'YYYY-MM-DD for one-time scheduling.' },
    time: { type: 'string', description: 'Local HH:mm for at, daily or weekly.' },
    timeZone: { type: 'string', description: 'Explicit IANA time zone when provided by the user.' },
    minutes: { type: 'integer', minimum: 1, maximum: 10080 },
    weekdays: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, minItems: 1, maxItems: 7 },
    expression: { type: 'string', maxLength: 200, description: 'Five-field Cron expression for cron.' },
  } },
} };
export const scheduleListTool = { type: 'function' as const, function: { name: SCHEDULE_LIST,
  description: 'List saved desktop automations when requested, or use clockOnly to read the local clock and time zone for a scheduling request.',
  parameters: { type: 'object', properties: { clockOnly: { type: 'boolean' } }, additionalProperties: false },
} };

export function parseAutomationProposal(args: Record<string, unknown>, conversationId: string): AutomationSpec {
  const { title, prompt, kind, target, date, time, timeZone, minutes, weekdays, expression } = args;
  if (typeof title !== 'string' || !title.trim() || title.length > 120 || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000
    || !timingKinds.includes(kind as AutomationSpec['kind']) || !['reuse', 'new', 'current'].includes(String(target))) {
    throw new ToolInputIssue('请提供自动化名称、执行指令、频率和执行对话。');
  }
  const spec: AutomationSpec = { title, prompt, kind: kind as AutomationSpec['kind'], target: target === 'current' ? 'existing' : target as 'reuse' | 'new' };
  if (target === 'current') spec.conversationId = conversationId;
  if (spec.kind === 'every') {
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw new ToolInputIssue('请输入有效间隔。');
    return { ...spec, minutes };
  }
  spec.timeZone = typeof timeZone === 'string' && timeZone ? timeZone : defaultAutomationTimeZone();
  if (spec.kind === 'cron') {
    if (typeof expression !== 'string' || !expression.trim() || expression.length > 200) throw new ToolInputIssue('请输入 Cron 表达式。');
    return { ...spec, expression };
  }
  if (typeof time !== 'string' || !/^\d\d:\d\d(?::\d\d)?$/.test(time)) throw new ToolInputIssue('请填写本地运行时间。');
  spec.time = time;
  if (spec.kind === 'at') {
    if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)) throw new ToolInputIssue('请填写运行日期。');
    spec.date = date;
  }
  if (spec.kind === 'weekly') {
    if (!Array.isArray(weekdays) || !weekdays.length || weekdays.length > 7 || !weekdays.every(day => Number.isInteger(day) && day >= 1 && day <= 7)) throw new ToolInputIssue('请选择至少一个有效的星期。');
    spec.weekdays = [...new Set(weekdays)].sort((a, b) => a - b);
  }
  return spec;
}
