import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { withChatActivity, type ChatActivityMap } from '../model/chatActivity';
import { ChatWorkbenchHistory } from './ChatWorkbenchHistory';

const rows = ['A','B','C'].map((id,i) => ({ id, title: `会话${id}`, model: 'default', archived: false, createdAt: i+1, updatedAt: i+1 }));
const noop = vi.fn(async () => undefined);
const history = (activityById: ChatActivityMap, activeId='A') => renderToStaticMarkup(<ChatWorkbenchHistory
  conversations={rows} activeId={activeId} activityById={activityById} emptyActive={false} onNew={noop} onNewProject={noop}
  onMoveProject={noop} onSelect={noop} onRename={noop} onArchive={noop} onRestore={noop} onExport={noop} onCopy={noop}
  onDelete={async()=>true} onError={noop} />);
const phases = (html:string) => [...html.matchAll(/<button[^>]*class="workbench-panel__item"[^>]*title="(会话[ABC])"[^>]*>(.*?)<\/button>/gs)]
  .map(([,title,body])=>[title, /class="chat-activity-ring"[^>]+aria-label="([^"]+)"/.exec(body)?.[1] || '空闲']);

describe('会话列表的运行标记', () => {
  it('切换选中项不移动转圈；后台一项结束时其他任务不受影响',()=>{
    let active: ChatActivityMap = withChatActivity(new Map(), 'A', 'running');
    active=withChatActivity(active,'C','waiting');
    expect(withChatActivity(active,'A','running')).toBe(active);
    expect(Object.fromEntries(phases(history(active,'B')))).toEqual({'会话A':'任务进行中','会话B':'空闲','会话C':'等待确认'});
    const ended=withChatActivity(active,'A');
    expect(Object.fromEntries(phases(history(ended,'A')))).toEqual({'会话A':'空闲','会话B':'空闲','会话C':'等待确认'});
    expect(history(withChatActivity(ended,'C'))).not.toContain('chat-activity-ring');
  });
});
