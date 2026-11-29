export type ChatActivity = 'running' | 'waiting';
export type ChatActivityMap = ReadonlyMap<string, ChatActivity>;

export function withChatActivity(previous: ChatActivityMap, id: string, phase?: ChatActivity): ChatActivityMap {
  if (previous.get(id) === phase) return previous;
  const next = new Map(previous);
  if (phase) next.set(id, phase); else next.delete(id);
  return next;
}
