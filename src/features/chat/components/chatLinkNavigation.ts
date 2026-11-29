import { openUrl } from '@tauri-apps/plugin-opener';
import { createContext, useContext } from 'react';

export const ChatLinkNavigation = createContext<((url: string) => void) | undefined>(undefined);

export function useChatLinkNavigation() {
  const openInChat = useContext(ChatLinkNavigation);
  return (value: string) => {
    let url: URL;
    try { url = new URL(value); } catch { return; }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return;
    if (openInChat) openInChat(url.href);
    else void openUrl(url.href).catch(console.error);
  };
}
