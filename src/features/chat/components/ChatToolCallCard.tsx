import { presentPathRejected, toolFailureReason } from '../model/chatFailureReason';
import { chatCommandJob } from '../model/chatCommandJob';
import { CREATE_DSH_PLUGIN } from '../tools/chatPluginDraft';
import { isChatImageCreationTool } from '../tools/canvasImageApproval';
import { pendingImageSummary } from '../tools/chatImageOutputOperation';
import { Ban, Check, ChevronDown, Clock3, LoaderCircle, Minus, Pause, Square, SquareTerminal } from 'lucide-react';
import { useId, useState } from 'react';
import type { ChatToolCall } from '../model/chatTypes';
import { amount, asFields, exitCode, readFields, readToolAction, receiptFailed, shortText, text, type ReceiptFields } from './chatToolActivity';
import { ChatRhinoStepPreview, isRhinoViewportTool } from './ChatRhinoStepPreview';
import './chatToolReceipt.css';
import { ChatMediaReadPreview } from './ChatMediaReadPreview';
import { mediaReadReceipt } from './mediaReadReceipt';

export { getToolActivityLabel, isToolActivityFailure } from './chatToolActivity';

const STATUS = {
  pending: '准备中', 'awaiting-approval': '等待确认', running: '执行中', completed: '已完成',
  cancelled: '已停止', declined: '已拒绝', error: '已记录',
} satisfies Record<ChatToolCall['status'], string>;

// Keep viewport parameters and diagnostics inspectable, including on failed/legacy calls.
// Redact only display copies; never use receipt strings as image sources.
const omitInlineImages = (text: string) => text.replace(/data:image\/[\w.+-]+;base64,[\w+/=-]+(?:[\r\n]+[\w+/=-]+)*/gi, '[已省略图像数据]');
const viewportJsonForDisplay = (json: string) => {
  try {
    return JSON.stringify(JSON.parse(json), function (this: ReceiptFields, key, value: unknown) {
      if (key === 'rhinoStepPreview' || key === 'transientRhinoImages'
        || /^(?:reasoning|reasoning_content|reasoningContent|modelReasoning)$/.test(key)) return undefined;
      if (typeof value !== 'string') return value;
      const imageBlock = this.type === 'image' || String(this.mimeType || this.mime_type || '').startsWith('image/');
      if ((imageBlock && (key === 'data' || key === 'base64')) || /^(?:image_?base64|b64_json)$/i.test(key)) {
        return '[已省略图像数据]';
      }
      return omitInlineImages(value);
    }, 2);
  } catch { return omitInlineImages(json); } // Some older failures contain just a diagnostic string.
};

function searchReceipt(call: ChatToolCall, result: ReceiptFields) {
  if (call.toolName !== 'web_search') return null;
  const rows = Array.isArray(result.results) ? result.results.map(asFields)
    .filter(row => row.readNote !== 'no_query_overlap') : undefined;
  const count = rows?.length;
  const distinguishesEvidence = rows?.some(row => row.readStatus === 'read' || row.readStatus === 'discovery_only');
  const readCount = distinguishesEvidence
    ? rows?.filter(row => row.readStatus === 'read' && !!text(row.content).trim()).length
    : undefined;
  const outcome = call.status !== 'completed' ? 'pending'
    : count == null ? 'unavailable' : count === 0 ? 'empty' : readCount === 0 ? 'leads' : 'success';
  const label = outcome === 'success' ? readCount == null ? `已找到 ${count} 条结果` : `已读 ${readCount} 条正文`
    : outcome === 'leads' ? `找到 ${count} 条线索，尚未读到正文`
      : outcome === 'empty' ? '未找到结果' : outcome === 'unavailable' ? '搜索结果不可用'
        : STATUS[call.status];
  return { outcome, label, count, readCount, rows };
}

type SearchReceipt = NonNullable<ReturnType<typeof searchReceipt>>;
function SearchDetails({ call, result, receipt }: { call: ChatToolCall; result: ReceiptFields; receipt: SearchReceipt }) {
  const [rawOpen, setRawOpen] = useState(false);
  const rawId = useId();
  const query = (text(result.query) || text(readFields(call.argumentsJson).query)).slice(0, 240);
  const sources = (receipt.outcome === 'pending' ? [] : receipt.rows || []).flatMap(item => {
    const { url, title, readStatus } = item;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return [];
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) return [];
      const detail = receipt.readCount == null ? '' : readStatus === 'read' && text(item.content).trim() ? '正文已读' : '待核实线索';
      return [{ url: parsed.href, host: parsed.hostname, title: text(title).slice(0, 160) || parsed.hostname, detail }];
    } catch { return []; }
  });
  return <>
    <dl>
      {query && <><dt>搜索词</dt><dd>{query}</dd></>}
      <dt>搜索服务</dt><dd>{text(result.provider).slice(0, 80) || '未提供'}</dd>
      <dt>搜索结果</dt><dd>{receipt.count == null || receipt.outcome === 'pending' ? receipt.label
        : receipt.readCount != null ? `${receipt.readCount} 条正文 · ${receipt.count - receipt.readCount} 条待核实线索`
          : `${receipt.count} 条结果 · ${new Set(sources.map(source => source.host)).size} 个来源网站`}</dd>
    </dl>
    {receipt.outcome === 'success' && receipt.readCount == null && <p>以上为搜索工具结果，模型回答状态单独显示。</p>}
    {sources.length > 0 && <ul aria-label="搜索来源">{sources.slice(0, 8).map((source, index) => (
      <li key={`${source.url}-${index}`}><a href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a> <small>{source.host}{source.detail && ` · ${source.detail}`}</small></li>
    ))}</ul>}
    {sources.length > 8 && <p>仅展示前 8 条 HTTP(S) 来源链接。</p>}
    {receipt.outcome !== 'pending' && Boolean(receipt.count) && !sources.length && <p>未提供有效的 HTTP(S) 来源链接。</p>}
    <button type="button" className="chat-tool-receipt__raw-toggle" aria-expanded={rawOpen} aria-controls={rawId} onClick={() => setRawOpen(!rawOpen)}>
      原始参数
    </button>
    <div id={rawId} hidden={!rawOpen}>{rawOpen && <>
      <pre>{call.argumentsJson}</pre>
    </>}</div>
  </>;
}

function batchReceipt(call: ChatToolCall, result: ReceiptFields) {
  if (call.toolName !== 'batch_image_operation') return null;
  const total = amount(result.total) ?? 0, completed = Math.min(total, amount(result.completed) ?? 0);
  const active = amount(result.active) ?? 0;
  const count = total > 0 ? `${completed}/${total}` : '';
  const phase = call.status === 'declined' && result.revisionRequested === true ? '等待修改'
    : call.status === 'cancelled' || result.cancelled === true ? '已停止'
    : call.status === 'pending' ? '分析需求' : call.status === 'awaiting-approval' ? '等待确认'
    : call.status !== 'running' ? STATUS[call.status] : result.phase === 'generating' ? '并行处理图片' : '准备独立任务';
  const stage = phase === '已完成' ? '整理并输出结果' : phase === '等待修改' ? '修改方案后重新发送'
    : phase === '等待确认' ? '确认执行方案' : phase;
  const summary = [phase !== '已完成' && phase !== '并行处理图片' && phase, count,
    active > 0 && `${active} 张进行中`].filter(Boolean).join(' · ');
  return { total, completed, active, started: amount(result.started), succeeded: amount(result.succeeded), stage, summary: summary || stage };
}
function BatchDetails({ batch }: { batch: NonNullable<ReturnType<typeof batchReceipt>> }) {
  return <dl>
    <dt>当前阶段</dt><dd>{batch.stage}</dd>
    {batch.total > 0 && <><dt>批量进度</dt><dd>
      {batch.completed} / {batch.total} 完成
      <progress aria-label="批量处理进度" value={batch.completed} max={batch.total} />
      {[batch.started != null && `已开始 ${batch.started} 张`, batch.active > 0 && `${batch.active} 张生成中`,
        batch.succeeded != null && `成功 ${batch.succeeded} 张`].filter(Boolean).join(' · ')}
    </dd></>}
  </dl>;
}

function attachmentSummary(call: ChatToolCall, result: ReceiptFields) {
  if (call.toolName !== 'read_chat_attachment' || call.status !== 'completed') return '';
  const count = amount(result.nativePagesRead);
  if (count === undefined) return '';
  if (count === 0 && result.nextCursor === null) return '已到正文末尾';
  const source = result.coverage === 'from_section' ? shortText(text(result.sectionLabel)) : '';
  const last = amount(result.lastNativePage);
  const extent = last !== undefined && last > 0 ? `已读 ${last} 段` : '';
  return [source, extent, result.nextCursor === null && '已到正文末尾'].filter(Boolean).join(' · ');
}

function reviewSummary(call: ChatToolCall) {
  if (['read_image', 'view_image'].includes(call.toolName) && call.status === 'completed') {
    const receipt = readFields(call.resultJson);
    if (receipt.nativeTool === call.toolName && receipt.operation === 'image_view' && receipt.imageCount === 1
      && Number.isSafeInteger(receipt.width) && Number.isSafeInteger(receipt.height)) {
      return `${receipt.width} × ${receipt.height}`;
    }
  }
  if (!['delegate_team', 'subagent', 'fork_subagent', 'send_message'].includes(call.toolName) || !['running', 'completed'].includes(call.status)) return '';
  const children = readFields(call.resultJson).children;
  if (!Array.isArray(children) || !children.length) return '';
  if (call.toolName !== 'delegate_team') return children.length > 1 ? `${children.length} 轮` : '';
  const tasks = readFields(call.argumentsJson).tasks;
  if (!Array.isArray(tasks) || !tasks.length) return '';
  const returned = new Set(children.filter(item => {
    const receipt = asFields(asFields(item).childReceipt);
    return text(receipt.requestId) && !Array.isArray(receipt.toolCalls);
  })
    .map(item => text(asFields(item).childName)).filter(Boolean));
  const count = tasks.filter(task => returned.has(text(asFields(task).name))).length;
  return count ? `已返回 ${count}/${tasks.length}` : '';
}

function psdSummary(call: ChatToolCall, result: ReceiptFields) {
  if (call.toolName !== 'create_layered_psd' || !['completed', 'running'].includes(call.status)) return '';
  const credits = amount(result.chargedCredits), layers = amount(result.layerCount);
  return [call.status === 'running' && shortText(text(result.message)), layers != null && `${layers} 层（含底图）`,
    credits != null && `实扣 ${credits} 积分`].filter(Boolean).join(' · ');
}
function PsdQuote({ result }: { result: ReceiptFields }) {
  const plan = asFields(result.proposal), offer = asFields(plan.offer);
  const total = amount(offer.creditsPerRequest), perLayer = amount(offer.creditsPerOutputImage);
  return <dl>
    {text(plan.sourceName) && <><dt>源图</dt><dd>{text(plan.sourceName)}</dd></>}
    {text(plan.prompt) && <><dt>分层要求</dt><dd>{text(plan.prompt)}</dd></>}
    {total != null && <><dt>报价</dt><dd>{perLayer == null ? `本次拆分 ${total} 积分`
      : `${perLayer} 积分/层（含底图） · 预留 ${total} 积分，按实际返回层数结算`}</dd></>}
  </dl>;
}

export function ChatToolCallCard({ call, needsCheck }: { call: ChatToolCall; needsCheck?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const action = readToolAction(call);
  const command = action.command !== undefined;
  const viewport = isRhinoViewportTool(call.toolName);
  const displayedResult = viewport && call.resultJson && expanded ? viewportJsonForDisplay(call.resultJson) : call.resultJson;
  // Ordinary successful calls may contain entire files or media. Only decode a
  // result when there is a known receipt to interpret; raw details stay lazy.
  const knowledgeSearch = call.toolName === 'search_agent_knowledge';
  const hasPendingImages = (call.status === 'completed' || call.status === 'error')
    && isChatImageCreationTool(call.toolName) && displayedResult?.includes('"pendingRequests"');
  const result = command || call.status === 'error' || knowledgeSearch || hasPendingImages || ['web_search', 'create_layered_psd', 'batch_image_operation', 'read_chat_attachment', 'read_media', 'present'].includes(call.toolName)
    ? readFields(displayedResult) : {};
  const pendingImages = hasPendingImages ? pendingImageSummary(result) : '';
  const attempted = !needsCheck && (call.status === 'error' || receiptFailed(call, result));
  const search = attempted ? null : searchReceipt(call, result);
  const batch = attempted ? null : batchReceipt(call, result);
  const psd = psdSummary(call, result);
  const mediaRead = attempted ? undefined : mediaReadReceipt(call, result);
  const failure = attempted ? toolFailureReason(call) : '';
  const pathRejected = call.toolName === 'present' && presentPathRejected(failure);
  const supplement = call.toolName === 'present' && !attempted && call.status === 'completed' && result.deliveryOrigin === 'local-supplement';
  const actionLabel = supplement ? '补交文件' : call.toolName === 'read_media' ? mediaRead?.kind === 'video' ? '读取视频' : mediaRead?.kind === 'audio' ? '读取音频' : '读取媒体' : action.label;
  const sources = knowledgeSearch && Array.isArray(result.matches) ? result.matches.map(asFields) : [];
  const unavailable = knowledgeSearch && Array.isArray(result.unavailableFiles) ? result.unavailableFiles.map(text).filter(Boolean) : [];
  const knowledgeSummary = knowledgeSearch && call.status === 'completed'
    ? [sources.length ? `找到 ${sources.length} 段资料` : '未找到相关段落', unavailable.length ? `${unavailable.length} 个文件不可读取` : ''].filter(Boolean).join(' · ')
    : '';
  const job = chatCommandJob(call);
  const jobNote = job?.state === 'stopping' ? '正在停止' : job?.state === 'killed' ? '已停止'
    : job?.state === 'failed' ? '运行失败' : job?.pending ? (job.released ? '收到补充，任务转入后台' : '后台运行中') : '';
  const state = needsCheck || pendingImages || jobNote ? 'notice' : attempted ? 'attempted' : ['empty', 'unavailable', 'leads'].includes(search?.outcome || '') ? 'notice' : call.status;
  const summary = needsCheck ? '待核对' : jobNote || pendingImages || (attempted ? ''
    : search?.label || batch?.summary || psd || mediaRead?.summary || knowledgeSummary || attachmentSummary(call, result) || reviewSummary(call) || (state === 'completed' ? '' : STATUS[call.status]));
  const code = command && !attempted ? exitCode(result) : undefined;
  const ssh = attempted ? {} : asFields(result.ssh);
  const sshRoute = ssh.route === 'alternate' ? '已尝试备用线路' : '';
  const note = summary || (code === 0 && sshRoute ? '备用线路成功' : '');
  const description = attempted && !pendingImages ? actionLabel : `${actionLabel}，${summary || STATUS[call.status]}`;
  const Icon = state === 'attempted' || state === 'notice' ? Minus : state === 'pending' ? Clock3
    : state === 'running' ? LoaderCircle : state === 'awaiting-approval' ? Pause : state === 'cancelled' ? Square
    : state === 'declined' ? Ban : command ? SquareTerminal : Check;

  return <div className="chat-tool-receipt">
    <button type="button" className="chat-tool__summary chat-tool-receipt__row" data-state={state}
      aria-expanded={expanded} aria-controls={detailsId} aria-label={description} title={description}
      onClick={() => setExpanded(value => !value)}>
      <Icon size={14} strokeWidth={1.5} aria-hidden="true" className="chat-tool-receipt__icon" />
      <span className="chat-tool-receipt__label">{action.command?.trim() || actionLabel}</span>
      {note && <span className="chat-tool-receipt__note" aria-live={batch || psd ? 'polite' : undefined}>{note}</span>}
      <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" className="chat-tool-receipt__chevron" />
    </button>
    {attempted && <p className="chat-tool-receipt__reason">{pathRejected ? '未能核实文件的保存位置，这次尝试未添加附件。' : failure}</p>}
    {viewport && <ChatRhinoStepPreview call={call} />}
    {mediaRead && <ChatMediaReadPreview call={call} receipt={mediaRead} />}
    {call.status === 'awaiting-approval' && call.toolName.startsWith('rhino_native_') && (
      <div className="chat-tool__approval">
        <span>将通过 RhinoAI 原生 MCP 操作当前绑定文档。请核对工具名称和参数后确认。</span>
        <pre className="chat-tool__native-approval-args">{viewportJsonForDisplay(call.argumentsJson).slice(0, 6000)}</pre>
      </div>
    )}
    <div id={detailsId} className="chat-tool-receipt__details" hidden={!expanded}>{expanded && (search
      ? <SearchDetails call={call} result={result} receipt={search} />
      : knowledgeSearch && !attempted ? <>
        {sources.length > 0 && <ul aria-label="知识库来源">{sources.map((source, index) => (
          <li key={index}>{text(source.fileName)} <small>提取文本第 {String(source.lineStart)}–{String(source.lineEnd)} 行</small></li>
        ))}</ul>}
        {unavailable.length > 0 && <p>暂不可读取：{unavailable.join('、')}</p>}
      </> : <>
        {batch && <BatchDetails batch={batch} />}
        {call.toolName === 'create_layered_psd' && !!result.proposal && <PsdQuote result={result} />}
        <dl>
          {command && <><dt>运行命令</dt><dd><pre>{action.command}</pre></dd></>}
          {code != null && <><dt>命令结果</dt><dd>退出码 {code}</dd></>}
          {sshRoute && <><dt>SSH 线路</dt><dd>{sshRoute} · 共连接 {amount(ssh.attempts) ?? 2} 次</dd></>}
          {ssh.failurePhase === 'before_authentication' && <><dt>连接阶段</dt><dd>在身份认证前断开</dd></>}
          {psd && <><dt>PSD 回执</dt><dd>{psd}</dd></>}
          <dt>工具</dt><dd>{call.toolName}</dd>
          {pathRejected && <><dt>文件交付诊断</dt><dd>{failure}</dd></>}
          {call.toolName !== CREATE_DSH_PLUGIN && <><dt>原始参数</dt><dd><pre>{viewport ? viewportJsonForDisplay(call.argumentsJson) : call.argumentsJson}</pre></dd></>}
          {!attempted && !batch && displayedResult && <><dt>原始结果</dt><dd><pre>{displayedResult}</pre></dd></>}
        </dl>
      </>)}
    </div>
  </div>;
}
