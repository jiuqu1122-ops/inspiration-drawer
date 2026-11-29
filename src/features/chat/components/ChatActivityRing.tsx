import type { ChatActivity } from '../model/chatActivity';

export function ChatActivityRing({ phase }: { phase?: ChatActivity }) {
  if (!phase) return null;
  const label = phase === 'waiting' ? '等待确认' : '任务进行中';
  return <i className="chat-activity-ring" role="img" aria-label={label} title={label} />;
}
