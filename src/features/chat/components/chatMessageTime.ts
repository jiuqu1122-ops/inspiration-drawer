import { useEffect, useState } from 'react';
import type { ChatMessage } from '../model/chatTypes';

function validDate(ms: number | undefined) {
  if (!ms || ms < 0) return;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

export function chatSentDate(message: ChatMessage) {
  // An assistant row is created before the answer and any mid-turn messages.
  const completed = message.role === 'assistant' && message.status !== 'streaming'
    ? validDate(message.generationCompletedAt) : undefined;
  return completed ?? validDate(message.createdAt);
}

const twoDigits = (value: number) => String(value).padStart(2, '0');
export const chatClock = (date: Date) => `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
export const chatFullTime = (date: Date) =>
  `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${chatClock(date)}`;

const localMidnight = (date: Date, offset = 0) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();

export function useChatToday(visible: boolean) {
  const [today, setToday] = useState(() => localMidnight(new Date()));
  useEffect(() => {
    if (!visible) return;
    let timer: number;
    function refresh() {
      const now = new Date();
      setToday(localMidnight(now));
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, localMidnight(now, 1) - now.getTime());
    }
    refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [visible]);
  return today;
}

// A fresh cursor per render also moves a heading when older messages are prepended.
export function chatDateLabels(today: number) {
  const current = new Date(today);
  const yesterday = localMidnight(current, -1);
  let previous: number | undefined;
  return (message: ChatMessage, lastNoteAt?: number) => {
    const date = chatSentDate(message);
    if (!date) return {};
    const day = localMidnight(date);
    // A legacy reply may only have its start time. Keep its own timestamp
    // without rolling the timeline back before a later, nested supplement.
    const beforeNote = lastNoteAt !== undefined && date.getTime() < lastNoteAt;
    const startsDay = !beforeNote && day !== previous;
    if (!beforeNote) previous = day;
    const year = date.getFullYear() === current.getFullYear() ? '' : `${date.getFullYear()}年`;
    const label = day === today ? '今天' : day === yesterday ? '昨天'
      : `${year}${date.getMonth() + 1}月${date.getDate()}日`;
    return {
      dayHeading: startsDay ? `${label} ${date.getHours()}:${twoDigits(date.getMinutes())}` : undefined,
      messageDay: label,
    };
  };
}
