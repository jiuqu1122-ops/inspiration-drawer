import { createContext, useContext } from 'react';
import { Wrench } from 'lucide-react';

// The workbench owns settings navigation. Never change network settings or
// start a new model request as a side effect of rendering a failed message.
export const OpenNetworkSettings = createContext<(() => void) | undefined>(undefined);

export function ChatNetworkRepair({ summary }: { summary: string }) {
  const open = useContext(OpenNetworkSettings);
  return <div className="chat-message__network">
    <span>{summary}</span>
    {open && <button type="button" title="打开设置中的网络修复" onClick={open}>
      <Wrench size={14} aria-hidden="true" />修复
    </button>}
  </div>;
}
