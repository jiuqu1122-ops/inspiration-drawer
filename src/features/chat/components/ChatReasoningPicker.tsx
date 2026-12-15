import { ChevronRight } from 'lucide-react';
import { useEffect, useState, type CSSProperties } from 'react';
import type { ChatRuntimeContextBudget } from '../context/chatRuntimeContext';
import { onReasoningRevoked, readChatModelBudget, reasoningOptions, reasoningPreference, saveReasoningPreference } from '../runtime/chatReasoning';

type Level = ReturnType<typeof reasoningOptions>[number];
const labels: Record<Level, string> = {
  none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '极致',
};

interface Selection {
  conversationId: string;
  model: string;
  budget: ChatRuntimeContextBudget;
  value?: Level;
}

// Use cached metadata for the closed pill and revalidate on opening. Never issue a completion.
export function useChatReasoning(conversationId: string | undefined, model: string, open: boolean) {
  const [selection, setSelection] = useState<Selection>();
  const current = selection && selection.conversationId === conversationId && selection.model === model
    ? selection : undefined;
  const lookup = open ? 'refresh' : current ? null : 'cached';
  useEffect(() => onReasoningRevoked((id, budget) => {
    if (id === conversationId && budget.model === model) {
      setSelection({ conversationId: id, model, budget });
    }
  }), [conversationId, model]);
  useEffect(() => {
    if (!lookup || !conversationId || !model) return;
    let active = true;
    readChatModelBudget(conversationId, model, lookup === 'refresh').then(budget => {
      if (!active) return;
      setSelection({ conversationId, model, budget, value: reasoningPreference(conversationId, budget) });
    }).catch(() => {
      if (!active) return;
      setSelection(undefined);
    });
    return () => { active = false; };
  }, [conversationId, model, lookup]);

  if (!conversationId || !current || !reasoningOptions(current.budget).length) return;
  const { budget, value } = current;
  return {
    budget, value, label: value ? labels[value] : '自动',
    onChange(level: string) {
      saveReasoningPreference(conversationId, budget, level);
      setSelection({ ...current, value: reasoningPreference(conversationId, budget) });
    },
  };
}

export function ChatReasoningSelect({ budget, value, onChange, modelLabel, onChooseModel }: {
  budget: ChatRuntimeContextBudget; value?: string; onChange: (level: string) => void;
  modelLabel: string; onChooseModel: () => void;
}) {
  const options = reasoningOptions(budget);
  if (!options.length) return null;
  const modelDefault = options.find(level => level === budget.defaultReasoningEffort);
  const index = options.findIndex(level => level === value) + 1;
  const level = options[index - 1];
  const label = level ? labels[level] : '自动';
  const description = level ? `${label} · ${level}` : modelDefault ? `自动 · 模型默认 · ${modelDefault}` : '自动 · 模型默认';
  const position = (step: number) => `${100 * step / options.length}%`;

  return <div className="chat-effort-panel" role="dialog" aria-label="模型与推理强度">
    <strong className="chat-effort-panel__value" title={description}>{label}</strong>
    <button type="button" className="chat-effort-panel__model" aria-haspopup="menu" aria-label={`选择模型，当前为 ${modelLabel}`}
      title={budget.model} onClick={onChooseModel}>
      <span>{modelLabel}</span><ChevronRight size={12} aria-hidden="true" />
    </button>
    <div className="chat-effort-slider" style={{ '--progress': position(index) } as CSSProperties}>
      <div className="chat-effort-slider__track" aria-hidden="true">
        <div className="chat-effort-slider__stops">
          {['', ...options].map((option, i) => (
            <i key={option} style={{ left: position(i), background: i < index ? 'white' : undefined }} />
          ))}
        </div>
      </div>
      <input type="range" min={0} max={options.length} step={1} value={index}
        aria-label="推理强度" aria-valuetext={description} title={description}
        onChange={event => onChange(options[event.currentTarget.valueAsNumber - 1] ?? '')} />
    </div>
  </div>;
}
