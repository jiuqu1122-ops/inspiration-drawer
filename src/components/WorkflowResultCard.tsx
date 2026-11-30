import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  FileText,
  Image as ImageIcon,
  Layers3,
  Lightbulb,
  LoaderCircle,
  Images,
  Minus,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import type { WorkflowResultCardData, WorkflowResultStage } from '../features/agentModel';
import { ChatMarkdown } from '../features/chat/components/ChatMarkdown';
import { formatCanvasTextResultMarkdown } from '../utils/canvasTextContextRouting';

type WorkflowResultCardProps = {
  result: WorkflowResultCardData;
  compact?: boolean;
};

const STATUS = {
  running: { label: '分析中', icon: LoaderCircle },
  success: { label: '已完成', icon: Check },
  partial: { label: '部分完成', icon: Minus },
  error: { label: '执行失败', icon: AlertTriangle },
} satisfies Record<WorkflowResultCardData['status'], { label: string; icon: typeof Check }>;

const STAGE_LABELS: Record<WorkflowResultStage['stage'], string> = {
  requirement: '需求分析',
  research: '灵感 / 参考分析',
  concept: '设计策略与概念',
  refinement: '方案评审与深化',
  delivery: '交付整理',
};

const TextAsset = ({ title, content }: { title: string; content: string }) => {
  const [copied, setCopied] = useState(false);
  const markdownContent = formatCanvasTextResultMarkdown(content);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copyContent = async (event: { preventDefault: () => void; stopPropagation: () => void }) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      await writeText(markdownContent);
      setCopied(true);
    } catch (error) {
      console.warn('复制工作流分析结果失败:', error);
    }
  };

  return (
    <details className="group/asset rounded-[var(--ui-radius-card)] border border-neutral-100 bg-white/72 px-2.5 py-2 dark:border-white/[0.07] dark:bg-white/[0.035]">
      <summary className="flex cursor-pointer list-none rounded-sm focus-visible:outline-2 focus-visible:outline-current items-center gap-1.5 text-[9px] font-bold text-neutral-600 dark:text-neutral-200">
        <FileText className="h-3 w-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span
          role="button"
          tabIndex={0}
          title="复制全文"
          className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[8px] font-medium text-neutral-400 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:hover:bg-white/[0.07] dark:hover:text-white"
          onClick={copyContent}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            void copyContent(event);
          }}
        >
          {copied ? <Check className="h-2.5 w-2.5" /> : <Copy className="h-2.5 w-2.5" />}
          {copied ? '已复制' : '复制'}
        </span>
        <span className="shrink-0 text-[8px] font-medium text-neutral-400 group-open/asset:hidden">展开</span>
        <span className="hidden shrink-0 text-[8px] font-medium text-neutral-400 group-open/asset:inline">收起</span>
      </summary>
      <div
        data-no-drag="true"
        className="mt-2 max-h-52 cursor-text select-text overflow-y-auto text-[9px] leading-4.5 text-neutral-500 [--chat-border:#e7e5e4] [--chat-border-strong:#d6d3d1] [--chat-raised:#fff] [--chat-sidebar:#fafaf9] [--chat-soft:#f5f5f4] [--chat-text:#44403c] [--chat-text-soft:#78716c] [--chat-muted:#a8a29e] [scrollbar-width:thin] dark:text-neutral-400 dark:[--chat-border:rgba(255,255,255,0.08)] dark:[--chat-border-strong:rgba(255,255,255,0.12)] dark:[--chat-raised:#20201f] dark:[--chat-sidebar:#292927] dark:[--chat-soft:rgba(255,255,255,0.06)] dark:[--chat-text:rgba(255,255,255,0.88)] dark:[--chat-text-soft:rgba(255,255,255,0.62)] dark:[--chat-muted:rgba(255,255,255,0.38)]"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <ChatMarkdown content={markdownContent} />
      </div>
    </details>
  );
};

export function WorkflowResultCard({ result, compact = false }: WorkflowResultCardProps) {
  const { label, icon: StatusIcon } = STATUS[result.status];
  const isRunning = result.status === 'running';
  const columns = compact ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-3';
  const resultMeta = [
    `${result.completedSteps}/${result.totalSteps} 步骤`,
    result.analysisResults.length > 0 ? `${result.analysisResults.length} 份文本` : '',
    result.inspirationReferences.length > 0 ? `${result.inspirationReferences.length} 个参考` : '',
    result.generationResults.length > 0 ? `${result.generationResults.length} 个结果` : '',
  ].filter(Boolean).join(' · ');
  const progress = result.totalSteps > 0
    ? Math.min(100, Math.max(0, result.completedSteps / result.totalSteps * 100))
    : 0;
  return (
    <article className="overflow-hidden rounded-[var(--ui-radius-card)] border border-neutral-200/85 bg-white shadow-none dark:border-white/[0.09] dark:bg-neutral-900">
      <header className="relative flex items-start gap-2.5 border-b border-neutral-100 px-3 py-2.5 dark:border-white/[0.07]">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--ui-radius-control)] bg-neutral-100 text-neutral-700 dark:bg-white/10 dark:text-neutral-200">
          <Layers3 className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.015em] text-neutral-800 dark:text-white/88">
              {result.title || result.workflowName}
            </h3>
            <span className="flex shrink-0 items-center gap-1 rounded-[var(--ui-radius-small)] bg-neutral-100 px-1.5 py-0.5 text-[9px] font-medium text-neutral-700 dark:bg-white/10 dark:text-neutral-200">
              <StatusIcon className={`h-3 w-3 ${isRunning ? 'motion-safe:animate-spin' : ''}`} />
              {label}
            </span>
          </div>
          <div className="mt-1 text-[9px] tabular-nums text-neutral-500 dark:text-neutral-400">{resultMeta}</div>
        </div>
        <span className="absolute inset-x-0 bottom-[-1px] h-px bg-neutral-100 dark:bg-white/[0.05]">
          <span className="block h-full bg-neutral-500 motion-safe:transition-[width] duration-300 dark:bg-neutral-400" style={{ width: `${progress}%` }} />
        </span>
      </header>

      <div className="space-y-4 px-3 pb-3 pt-2.5">
        {result.tasks && result.tasks.length > 0 && (
          <section>
            <div className="mb-1.5 flex items-center justify-between text-[10px] font-semibold text-neutral-500 dark:text-white/55">
              <span>任务进度</span>
              <span className="tabular-nums text-neutral-500 dark:text-neutral-400">{result.completedSteps}/{result.totalSteps}</span>
            </div>
            <div className="overflow-hidden rounded-[var(--ui-radius-card)] border border-neutral-100 bg-neutral-50/45 dark:border-white/[0.07] dark:bg-white/[0.025]">
              {result.tasks.map((task, index) => {
                const isDone = task.status === 'success';
                const isActive = task.status === 'running';
                const isFailed = task.status === 'failed';
                const isSkipped = task.status === 'skipped';
                return (
                  <div key={task.id} className={`flex min-h-7 items-center gap-2 border-b border-neutral-100 px-2 py-1.5 last:border-b-0 dark:border-white/[0.06] ${isActive ? 'bg-neutral-100 dark:bg-white/[0.06]' : ''}`}>
                    <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--ui-radius-small)] text-[7px] font-semibold ${
                      isDone
                        ? 'text-neutral-700 dark:text-neutral-200'
                        : isActive
                          ? 'bg-neutral-700 text-white dark:bg-neutral-200 dark:text-neutral-800'
                          : isFailed
                            ? 'bg-red-100 text-red-600 dark:bg-red-400/15 dark:text-red-200'
                            : 'bg-neutral-100 text-neutral-400 dark:bg-white/[0.07] dark:text-white/35'
                    }`}>
                      {isDone ? <Check className="h-2.5 w-2.5" /> : isActive ? <LoaderCircle className="h-2.5 w-2.5 motion-safe:animate-spin" /> : isFailed ? <AlertTriangle className="h-2.5 w-2.5" /> : isSkipped ? <Minus className="h-2.5 w-2.5" /> : index + 1}
                    </span>
                    <span className={`min-w-0 flex-1 truncate text-[10px] font-semibold ${isActive ? 'text-neutral-900 dark:text-white' : 'text-neutral-600 dark:text-white/62'}`}>
                      {task.label}
                    </span>
                    <span className={`shrink-0 text-[9px] font-medium ${isFailed ? 'text-red-500 dark:text-red-300' : isActive ? 'text-neutral-800 dark:text-neutral-100' : 'text-neutral-500 dark:text-neutral-400'}`}>
                      {isDone ? '已完成' : isActive ? '运行中' : isFailed ? '失败' : isSkipped ? '已跳过' : task.status === 'ready' ? '准备中' : '等待中'}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        )}
        {result.stages.length > 0 ? (
          <section>
            <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold text-neutral-500 dark:text-white/55">
              <Lightbulb className="h-3 w-3" />文字节点结果
            </div>
            <div className="space-y-2">
              {result.stages.map((stage, index) => (
                <div key={`${stage.stage}:${stage.nodeId || index}`} className="flex items-start gap-2">
                  <span className="mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-[var(--ui-radius-small)] bg-neutral-100 text-[7px] font-semibold text-neutral-500 dark:bg-white/[0.07] dark:text-white/45">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 text-[10px] font-semibold text-neutral-500 dark:text-white/45">
                      {STAGE_LABELS[stage.stage]}
                    </div>
                    <TextAsset title={stage.title} content={stage.summary} />
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : (
          <>
            {result.designStrategy && (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 text-[9px] font-semibold text-neutral-600 dark:text-white/65">
                  <Lightbulb className="h-3.5 w-3.5" />设计策略
                </div>
                <TextAsset title={result.designStrategy.title} content={result.designStrategy.content} />
              </section>
            )}
            {result.analysisResults.length > 0 && (
              <section>
                <div className="mb-1.5 flex items-center gap-1.5 text-[9px] font-semibold text-neutral-600 dark:text-white/65">
                  <FileText className="h-3.5 w-3.5" />分析结果
                </div>
                <div className="space-y-1.5">
                  {result.analysisResults.map(asset => (
                    <TextAsset key={`${asset.nodeId}:${asset.artifactType || asset.title}`} title={asset.title} content={asset.content} />
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {result.inspirationReferences.length > 0 && (
          <section>
            <div className="mb-1.5 flex items-center gap-1.5 text-[9px] font-semibold text-neutral-600 dark:text-white/65">
              <Images className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400" />参考资料
            </div>
            <div className={`grid ${columns} gap-1.5`}>
              {result.inspirationReferences.map(reference => (
                <div key={reference.id} className="overflow-hidden rounded-[var(--ui-radius-card)] border border-neutral-100 bg-white/72 dark:border-white/[0.07] dark:bg-white/[0.035]">
                  <div className="flex aspect-[4/3] items-center justify-center overflow-hidden bg-neutral-100 dark:bg-white/[0.04]">
                    {reference.thumbnail ? (
                      <img src={reference.thumbnail} alt="" loading="lazy" className="h-full w-full object-cover" />
                    ) : (
                      <ImageIcon className="h-4 w-4 text-neutral-300 dark:text-white/25" />
                    )}
                  </div>
                  <div className="px-2 py-1.5">
                    <div className="truncate text-[8px] font-bold text-neutral-600 dark:text-white/62">{reference.name}</div>
                    {reference.role && <div className="mt-0.5 truncate text-[9px] text-neutral-500 dark:text-neutral-400">{reference.role}</div>}
                    {reference.reason && (
                      <div className="mt-0.5 line-clamp-2 text-[7px] leading-3 text-neutral-400 dark:text-white/34" title={reference.reason}>
                        {reference.reason}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {result.generationResults.length > 0 && (
          <section>
            <div className="mb-1.5 flex items-center gap-1.5 text-[9px] font-semibold text-neutral-600 dark:text-white/65">
              <ImageIcon className="h-3.5 w-3.5" />生成结果
            </div>
            <div className={`grid ${columns} gap-1.5`}>
              {result.generationResults.map(output => {
                const source = output.thumbnail || output.url;
                return (
                  <div key={output.id} className="overflow-hidden rounded-[var(--ui-radius-card)] border border-neutral-100 bg-white/72 dark:border-white/[0.07] dark:bg-white/[0.035]">
                    <div className="flex aspect-[4/3] items-center justify-center overflow-hidden bg-neutral-100 dark:bg-white/[0.04]">
                      {source ? (
                        output.assetType === 'audio'
                          ? <audio src={output.url} controls preload="metadata" className="w-full" />
                          : output.mediaType === 'video'
                          ? <video src={source} muted preload="metadata" className="h-full w-full object-cover" />
                          : <img src={source} alt="" loading="lazy" className="h-full w-full object-cover" />
                      ) : (
                        <ImageIcon className="h-4 w-4 text-neutral-300 dark:text-white/25" />
                      )}
                    </div>
                    <div className="truncate px-2 py-1.5 text-[8px] font-bold text-neutral-600 dark:text-white/62">{output.name}</div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {result.nextSteps.length > 0 && (
          <section className="border-t border-neutral-200 pt-3 dark:border-white/10">
            <div className="mb-1.5 flex items-center gap-1.5 text-[9px] font-semibold text-neutral-700 dark:text-neutral-200">
              <ArrowRight className="h-3.5 w-3.5" />下一步建议
            </div>
            <ul className="space-y-1 text-[9px] leading-4 text-neutral-600 dark:text-white/55">
              {result.nextSteps.map((step, index) => <li key={`${index}:${step}`}>• {step}</li>)}
            </ul>
          </section>
        )}

        {result.error && (
          <div className="flex items-start gap-1.5 rounded-[var(--ui-radius-card)] bg-red-50 px-2.5 py-2 text-[8px] leading-4 text-red-600 dark:bg-red-400/8 dark:text-red-200">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span>{result.error}</span>
          </div>
        )}
      </div>
    </article>
  );
}
