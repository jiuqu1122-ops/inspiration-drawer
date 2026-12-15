import { useId, useRef, useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import type { ChatToolCall } from '../model/chatTypes';
import { getChatToolLabel } from '../tools/chatToolLabels';
import './chatToolApproval.css';
import { dshDelegationUsesWallet } from '../tools/dshDelegation';
import { ChatApprovalVerificationError } from '../runtime/chatHarnessApproval';
import { isDshInstalledPluginTool, pluginApprovalBundle } from '../tools/dshInstalledPlugins';
import { CREATE_DSH_PLUGIN } from '../tools/chatPluginDraft';
import { APPLY_DRAWER_THEME } from '../tools/chatDrawerAdaptation';
import { parseDrawerTheme, themeTargets, themeTextureLabels } from '../../drawer/drawerVisualStyle';
import { SCHEDULE_CREATE } from '../tools/chatAutomation';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function parse(json?: string | null) {
  try { return record(JSON.parse(json || '')); } catch { return {}; }
}
function text(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }
function price(value: unknown) {
  return (typeof value === 'number' || text(value)) && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
}
function approvalCopy(call: ChatToolCall) {
  const args = parse(call.argumentsJson);
  const op = text(args.operation);
  const app = text(args.appId);
  const appName = /^msedge$/i.test(app) ? 'Microsoft Edge' : app;
  const label = getChatToolLabel(call.toolName);
  const targetWindow = [appName, text(args.windowId) && `窗口 ${text(args.windowId)}`].filter(Boolean).join(' · ');
  if (call.toolName === SCHEDULE_CREATE) {
    const proposal = record(parse(call.resultJson).proposal);
    const automation = record(proposal.automation);
    const target = automation.target === 'existing' ? '当前对话' : automation.target === 'new' ? '每次新建对话' : '使用同一个专用对话';
    return { title: '创建自动化任务？', info: [text(automation.title), text(proposal.timing), target].join(' · '),
      command: text(automation.prompt), cost: '每次执行沿用钱包模型计费。', invalid: !text(automation.prompt) };
  }
  if (call.toolName === 'create_layered_psd') {
    const plan = record(parse(call.resultJson).proposal);
    const offer = record(plan.offer), total = price(offer.creditsPerRequest), perLayer = price(offer.creditsPerOutputImage);
    const cost = total == null ? '未取得报价，暂不能确认。' : perLayer == null ? `本次拆分 ${total} 积分。`
      : `${perLayer} 积分/层（含底图），预留 ${total} 积分，按实际返回层数结算。`;
    return { title: '使用图层拆分制作 PSD？', info: [text(plan.sourceName), text(plan.prompt)].filter(Boolean).join(' · '), cost, invalid: total == null };
  }
  if (call.toolName === 'desktop_control') {
    if (op === 'list_windows') return { title: `允许查看${appName ? ` ${appName} 的` : '目标应用的'}窗口列表吗？` };
    if (op === 'focus') return { title: '允许切换到这个窗口吗？', info: targetWindow };
    if (op === 'observe') return { title: '允许查看这个窗口的内容吗？', info: targetWindow };
    if (op === 'press_key') {
      const keys = [...(Array.isArray(args.modifiers) ? args.modifiers.map(text) : []), text(args.key)].filter(Boolean);
      return { title: '允许向这个窗口发送按键吗？', info: [keys.join(' + ').toUpperCase(), targetWindow].filter(Boolean).join(' · ') };
    }
    if (op === 'type') return { title: '允许在这个窗口输入文字吗？', info: [targetWindow, text(args.text)].filter(Boolean).join(' · ') };
    if (op === 'click') return { title: '允许点击这个窗口吗？', info: [targetWindow, `${args.x}, ${args.y}`].filter(Boolean).join(' · ') };
    return { title: '允许这次电脑操作吗？', info: [targetWindow, op].filter(Boolean).join(' · ') };
  }
  if ((call.toolName === 'local_project' && op === 'run') || (call.toolName === 'local_computer' && op === 'run_command')) return {
    title: call.toolName === 'local_computer' ? '允许在这台电脑上运行这条命令吗？' : '允许在绑定的项目中运行这条命令吗？',
    info: call.toolName === 'local_computer' ? '工作目录 · 当前 Windows 用户目录' : `工作目录 · ${text(args.path) || '.'}`,
    command: typeof args.command === 'string' ? args.command : '',
    invalid: !text(args.command),
  };
  if (call.toolName === 'local_project') return { title: '允许这次本地项目操作吗？', info: [op, text(args.path)].filter(Boolean).join(' · ') };
  if (dshDelegationUsesWallet(call.toolName)) return {
    title: '允许子智能体执行这项任务吗？',
    info: [text(args.description), text(args.agent), '这次执行使用钱包计费'].filter(Boolean).join(' · '),
    command: text(args.prompt) || text(args.message),
  };
  if (['enhance_image', 'enhance_video', 'interpolate_video'].includes(call.toolName)) {
    const subject = call.toolName === 'enhance_image' ? '图片' : '视频';
    const action = call.toolName === 'interpolate_video' ? '补帧' : `${args.scale || 2} 倍增强`;
    return { title: `对这份${subject}执行${action}？`, info: '使用本机处理工具，完成后在对话中查看结果。' };
  }
  if (call.toolName === 'canvas_run_workflow') return {
    title: '运行当前画布上的工作流？',
    info: [text(parse(call.resultJson).canvasId), ...(Array.isArray(args.nodeIds) ? args.nodeIds.map(text) : []), '运行可能消耗钱包额度'].filter(Boolean).join(' · '),
  };
  if (call.toolName === 'canvas_install_skill') return {
    title: '在目标画布启用这个 Skill？',
    info: [text(parse(call.resultJson).canvasId), text(args.skillId)].filter(Boolean).join(' · '),
  };
  if (call.toolName === 'create_agent') {
    const files = record(parse(call.resultJson).proposal).knowledgeFiles;
    if (Array.isArray(files) && files.length) return {
      title: '创建智能体并保存这些知识库文件？',
      info: [text(args.name), ...files.map(text)].filter(Boolean).join(' · '),
    };
  }
  if (call.toolName === 'canvas_create_workflow_draft') return {
    title: '创建工作流草稿？', info: text(record(args.workflowDraft).name),
  };
  if (call.toolName === 'canvas_update_workflow_draft') {
    return args.action === 'save_draft_as_workflow'
      ? { title: '保存工作流并添加到画布？', info: '保存后不会自动运行。' }
      : { title: '更新工作流草稿？', info: text(record(args.outputSpec).title) };
  }
  if (call.toolName === 'canvas_enable_plugin') return {
    title: args.enabled === false ? '在目标画布停用这个插件？' : '在目标画布启用这个插件？',
    info: [text(parse(call.resultJson).canvasId), text(args.pluginId)].filter(Boolean).join(' · '),
  };
  if (call.toolName === 'plugin_manager') return {
    title: args.action === 'install_bundle' ? '安装这个 Harness 插件？' : '允许这次插件管理操作？',
    info: [text(args.action), text(args.target), text(args.registry)].filter(Boolean).join(' · '),
    ...(args.action === 'install_bundle' ? { cost: '插件代码会在本机运行。' } : {}),
  };
  if (call.toolName === CREATE_DSH_PLUGIN) {
    const project = text(record(parse(call.resultJson).proposal).pluginDraftRoot);
    const panelTitle = text(record(args.panel).title);
    return {
      title: '保存这个灵感抽屉插件包？',
      info: [text(args.name), panelTitle && `插件页面「${panelTitle}」`, project].filter(Boolean).join(' · '),
      cost: '保存并安装会启用该插件，插件代码会在本机运行。',
      invalid: !project,
    };
  }
  if (call.toolName === 'plugin_market') return { title: '允许查询插件索引？', info: text(args.url) };
  if (isDshInstalledPluginTool(call.toolName)) {
    const proposal = record(parse(call.resultJson).proposal);
    return {
      title: '允许已安装的插件运行？',
      info: [text(proposal.pluginBundle), text(proposal.pluginTool) || call.toolName.slice('dsh_plugin__'.length + 17)].filter(Boolean).join(' · '),
    };
  }
  return { title: `允许${label}吗？`, info: `${call.toolName} · 此操作需要授权。` };
}

export function ChatToolApproval({ call, onResolve }: { call: ChatToolCall; onResolve: (id: string, approved: boolean, installPluginDraft?: boolean, allowPluginForTurn?: boolean) => Promise<void> }) {
  const heading = useId();
  const inFlight = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [reviewError, setReviewError] = useState('');
  if (call.status !== 'awaiting-approval' || call.toolName === 'batch_image_operation') return null;
  const copy = approvalCopy(call);
  const psd = call.toolName === 'create_layered_psd';
  const draft = call.toolName === CREATE_DSH_PLUGIN;
  let theme: ReturnType<typeof parseDrawerTheme> | undefined;
  if (call.toolName === APPLY_DRAWER_THEME) {
    try { theme = parseDrawerTheme(record(parse(call.resultJson).proposal).drawerTheme); } catch { /* Invalid proposals cannot be approved. */ }
  }
  const invalid = copy.invalid || (call.toolName === APPLY_DRAWER_THEME && !theme);
  const installedPlugin = pluginApprovalBundle(call);
  const decide = async (approved: boolean, installPluginDraft?: boolean, allowPluginForTurn?: boolean) => {
    if (inFlight.current || uncertain || (approved && invalid)) return;
    inFlight.current = true; setSubmitting(true); setReviewError('');
    try { await onResolve(call.id, approved, installPluginDraft, allowPluginForTurn); }
    catch (error) {
      if (error instanceof ChatApprovalVerificationError) setReviewError(error.message);
      else setUncertain(true);
    }
    finally { inFlight.current = false; setSubmitting(false); }
  };
  return <section className="chat-approval" aria-labelledby={heading}>
    <div className="chat-prompt__header">
      <span><ShieldCheck size={14} aria-hidden="true" />操作确认</span>
      <button type="button" className="chat-prompt__close" aria-label="关闭并取消" disabled={submitting || uncertain}
        onClick={() => void decide(false)}><X size={16} aria-hidden="true" /></button>
    </div>
    <div className="chat-approval__copy">
      <h2 id={heading} aria-live="polite">{theme ? `应用「${theme.name}」主题？` : copy.title}</h2>
      {theme ? <>
        <p>{theme.targets.map(target => themeTargets[target]).join('、')} · 可在「设置 → 外观」切换</p>
        {theme.layout?.chatWidth && <p>聊天内容最大宽度 {theme.layout.chatWidth} 像素</p>}
        {theme.layout?.sidebarWidth && <p>会话侧栏宽度 {theme.layout.sidebarWidth} 像素</p>}
        {theme.texture && <p>聊天背景 · {themeTextureLabels[theme.texture]}</p>}
        <div className="chat-approval__palettes" aria-label="主题配色预览">
          {([['浅色', theme.light], ['深色', theme.dark]] as const).map(([label, palette]) =>
            <span key={label} style={{ color: palette.text, background: palette.background, borderColor: palette.border }}>
              <i aria-hidden="true" style={{ background: palette.accent }} />{label}
            </span>)}
        </div>
      </> : copy.info && <p>{copy.info}</p>}
      {installedPlugin && <p>全部允许仅适用于本轮的这个插件。</p>}
      {copy.command && <pre className="chat-approval__command">{copy.command}</pre>}
      {copy.cost && <p>{copy.cost}</p>}
      {reviewError && <p role="alert">{reviewError}</p>}
      {uncertain && <p role="alert">未收到确认结果，请先查看工具记录。不会自动重试。</p>}
    </div>
    <details className="chat-approval__details"><summary>操作详情</summary><code>{call.toolName}</code><pre>{call.argumentsJson || '{}'}</pre></details>
    <div className="chat-approval__actions">
      <button type="button" disabled={submitting || uncertain} onClick={() => void decide(false)}>{psd ? '不用' : '拒绝'}</button>
      {draft && <button type="button" disabled={submitting || uncertain || copy.invalid} onClick={() => void decide(true)}>仅保存</button>}
      {installedPlugin && <button type="button" disabled={submitting || uncertain || copy.invalid}
        onClick={() => void decide(true, undefined, true)}>本轮全部允许</button>}
      <button type="button" className="chat-approval__allow" disabled={submitting || uncertain || invalid}
        onClick={() => void decide(true, draft || undefined)}>{theme ? '保存并应用' : draft ? '保存并安装' : psd ? '使用图层拆分' : '允许一次'}</button>
    </div>
  </section>;
}
