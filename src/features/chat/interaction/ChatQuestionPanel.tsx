import { useId, useRef, useState } from 'react';
import type { Answers, ChatQuestion } from './chatInteraction';
import './chatQuestionPanel.css';

type Props = {
  card: ChatQuestion;
  onAnswer: (card: ChatQuestion, answers: Answers, continueTurn: boolean) => Promise<void>;
  onCancel: (card: ChatQuestion) => void;
};
export function ChatQuestionPanel({ card, onAnswer, onCancel }: Props) {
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

  return <form className="chat-question" aria-labelledby={`${id}-title`} onSubmit={e => {
    e.preventDefault();
    submit(false);
  }} onKeyDown={e => {
    if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); cancel(); }
  }}>
    <div><strong id={`${id}-title`}>需要你补充的信息</strong><p>回答用于澄清需求。需要审批的操作仍须单独确认。</p></div>
    <div className="chat-question__body">
      {card.questions.map((q, i) => <fieldset key={q.id} disabled={sending}>
        <legend>{q.header && <small>{q.header} · </small>}{q.question}</legend>
        {Boolean(q.options?.length) && <p>{q.multiSelect ? '可多选，也可补充说明。' : '单选，或填写自己的回答。'}</p>}
        {q.options?.map(o => <label key={o.label} className="chat-question__option">
          <input type={q.multiSelect ? 'checkbox' : 'radio'} name={`${id}-q${i}`} checked={draft[i].selected.includes(o.label)}
            onChange={e => { const checked = e.currentTarget.checked; edit(i, a => q.multiSelect
              ? { ...a, selected: checked ? [...a.selected, o.label] : a.selected.filter(label => label !== o.label) }
              : { id: q.id, selected: [o.label] }); }} />
          <span>{o.label}{o.description && <small>{o.description}</small>}</span>
        </label>)}
        <label className="chat-question__custom">{q.options?.length ? '其他回答' : '你的回答'}
          <textarea rows={1} maxLength={1000} value={draft[i].custom ?? ''} onChange={e => {
            const custom = e.currentTarget.value; edit(i, a => ({ ...a, custom, selected: q.multiSelect || !custom.trim() ? a.selected : [] }));
          }} />
        </label>
      </fieldset>)}
    </div>
    <div className="chat-question__footer"><small role="status">{uncertain ? '未收到提交回执，请检查会话记录。' : sending ? '正在提交回答…' : '选择“回答并继续”后，后续模型调用按原规则计费。'}</small>
      <button type="button" disabled={sending} onClick={cancel}>取消</button>
      <button type="submit" disabled={sending || !complete}>仅保存回答</button>
      <button type="button" disabled={sending || !complete} onClick={() => submit(true)}>回答并继续</button>
    </div>
  </form>;
}
