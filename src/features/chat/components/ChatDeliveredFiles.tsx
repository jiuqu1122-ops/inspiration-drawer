import { ChevronDown } from 'lucide-react';
import { useId, useState, type ComponentProps, type ReactElement } from 'react';
import type { ChatGeneratedFileCard } from './ChatGeneratedFileCard';

type FileCard = ReactElement<ComponentProps<typeof ChatGeneratedFileCard>>;
const visibleCount = 4;

// Keep original keys when the disclosure opens, so an already playing video
// keeps its position. The same list can grow over several present receipts.
export function ChatDeliveredFiles({ cards }: { cards: FileCard[] }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (!cards.length) return null;
  const collapsible = cards.length > visibleCount;
  let visible = cards;
  if (collapsible && !expanded) {
    visible = cards.slice(0, visibleCount);
    // A single video can be the last file after many stills or source files.
    const video = cards.findIndex(({ props }) => !props.hasPlayer && props.file.mimeType?.startsWith('video/')
      && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(props.file.path));
    if (video >= visibleCount) visible[visibleCount - 1] = cards[video];
  }
  return <>
    <div id={listId} className="chat-delivered-files">{visible}</div>
    {collapsible && <button type="button" className="chat-delivered-files__toggle"
      aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(value => !value)}>
      {expanded ? '收起文件列表' : '展开全部 ' + cards.length + ' 个文件'}<ChevronDown size={14} aria-hidden="true" />
    </button>}
  </>;
}
