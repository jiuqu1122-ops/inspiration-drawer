import { useId, useRef, useState } from 'react';
import { MessageCircleQuestion, Pencil, X } from 'lucide-react';
import type { Answers, ChatQuestion } from './chatInteraction';
import { generatedMediaSource } from '../components/ChatGeneratedImageCard';
import './chatQuestionPanel.css';

type Props = {
  card: ChatQuestion;
  onAnswer: (card: ChatQuestion, answers: Answers, continueTurn: boolean) => Promise<void>;
  onSkip: (card: ChatQuestion) => void;
  onCancel: (card: ChatQuestion) => void;
};
export function ChatQuestionPanel({ card, onAnswer, onCancel, onSkip }: Props) {
  const id = useId();
  const [draft, setDraft] = useState<Answers>(() => card.questions.map(q => ({ id: q.id, selected: [] })));
  const [sending, setSending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const claimed = useRef(false);
  const complete = draft.every(a => a.selected.length || a.custom?.trim());
  const edit = (index: number, change: (a: Answers[number]) => Answers[number]) =>
    setDraft(prev => prev.map((a, i) => i === index ? change(a) : a));
  const cancel = () => { if (!claimed.current) { claimed.current = true; onCancel(card); } };

  const submit = (continueTurn: boolean) => {
    if (claimed.current || !complete) return;
    claimed.current = true; setSending(true);
    const answers = draft.map(({ id, selected, custom }) => ({ id, selected, ...(custom?.trim() ? { custom: custom.trim() } : {}) }));
    void onAnswer(card, answers, continueTurn).catch(() => setUncertain(true));
  };


  const customAnswer = (index: number) => {
    const question = card.questions[index];
    return <label className="chat-question__custom">
      <Pencil size={14} aria-hidden="true" />
      <textarea rows={1} disabled={sending} maxLength={1000} value={draft[index].custom ?? ''}
        aria-label={question.question + ' 自填回答'} placeholder={question.options?.length ? '或自行撰写回复' : '撰写回复'}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit(true);
          }
        }}
        onChange={event => {
          const custom = event.currentTarget.value;
          edit(index, a => ({ ...a, custom, selected: question.multiSelect || !custom.trim() ? a.selected : [] }));
        }} />
    </label>;
  };
  return <form className="chat-question" aria-labelledby={id} onSubmit={e => {
    e.preventDefault();
    submit(true);
  }} onKeyDown={e => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    if (card.questions.length === 1 && !sending && !e.altKey && !e.ctrlKey && !e.metaKey
      && /^[1-8]$/.test(e.key) && !(e.target instanceof HTMLTextAreaElement)) {
      const option = e.currentTarget.querySelectorAll<HTMLInputElement>('.chat-question__option input')[Number(e.key) - 1];
      if (option) { e.preventDefault(); option.focus(); option.click(); }
    }
  }}>
    <div className="chat-prompt__header">
      <span id={id}><MessageCircleQuestion size={15} aria-hidden="true" />问题</span>
      <small>请在 {new Date(card.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })} 前回答，超时或切换会话会停止本轮。</small>
      <button className="chat-prompt__close" type="button" aria-label="关闭并取消" disabled={sending} onClick={cancel}><X size={16} /></button>
    </div>
    <div className="chat-question__body">
      {card.questions.map((q, i) => <fieldset key={q.id} disabled={sending}>
        <legend>{q.header && <small>{q.header} · </small>}{q.question}{q.multiSelect && <small>（可多选）</small>}</legend>
        {q.options?.map((o, j) => {
          // Treat the model's description only as an opaque key, never as a URL.
          const item = card.imageOptions?.find(image => image.id === o.description);
          const preview = item && generatedMediaSource({ id: item.id, type: 'image', path: item.path, thumbnail: item.thumbnailPath || undefined });
          return <label key={o.label} className="chat-question__option">
            <input type={q.multiSelect ? 'checkbox' : 'radio'} name={id + '-q' + i} checked={draft[i].selected.includes(o.label)}
              onChange={e => { const checked = e.currentTarget.checked; edit(i, a => q.multiSelect
                ? { ...a, selected: checked ? [...a.selected, o.label] : a.selected.filter(label => label !== o.label) }
                : { id: q.id, selected: [o.label] }); }} />
            <span className="chat-question__number" aria-hidden="true">{j + 1}</span>
            {preview && <img className="chat-question__preview" src={preview} alt="" referrerPolicy="no-referrer"
              onError={event => { event.currentTarget.hidden = true; }} />}
            <span>{o.label}{!preview && o.description && <small>{o.description}</small>}</span>
          </label>;
        })}
        {card.questions.length > 1 && customAnswer(i)}
      </fieldset>)}
    </div>
    <div className="chat-question__footer">
      {card.questions.length === 1 && customAnswer(0)}
      {uncertain && <small role="alert">未收到提交回执，请检查会话记录。</small>}
      <div className="chat-question__actions">
        {complete && !sending && <button type="button" className="chat-question__save" onClick={() => submit(false)}>仅保存回答</button>}
        <button type="button" disabled={sending} title="不回答，继续当前任务" onClick={() => {
          if (!claimed.current) { claimed.current = true; onSkip(card); }
        }}>跳过</button>
        <button type="submit" title="回答并继续" disabled={sending || !complete}>{sending ? '发送中…' : '发送'}</button>
      </div>
    </div>
  </form>;
}
