import { invoke } from '@tauri-apps/api/core';
import { drawerBundlesChanged } from '../../drawer/drawerNativeExtensions';
import { chatDshFileReference, readableChatAttachmentName } from '../attachments/chatAttachmentPages';
import type { ChatMessage } from '../model/chatTypes';

export const chatPluginInstallTool = {
  type: 'function' as const,
  function: {
    name: 'install_chat_plugin',
    description: 'Install one DSH plugin archive the user attached to this conversation. Use only when the user explicitly wants it installed. Pass its attachment ID, never a path, URL or npm package name.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { attachmentId: { type: 'string', minLength: 1, maxLength: 256 } },
      required: ['attachmentId'],
    },
  },
};

export function isChatPluginInstallRequest(text: string) {
  if (/(?:不要|不用|别|先不|暂不|无需|不需要|不必|禁止|我自己).{0,12}(?:装|导入)|(?:怎么|如何)\s*(?:安?装|导入)|安装(?:说明|指南|教程|步骤)|\b(?:do not|don't|never|how to)\s+install\b/i.test(text)) return false;
  return /(?:安装|导入|装(?:这个|这款|该|一个|上)).{0,30}(?:插件|附件|压缩包|安装包|\.tgz|\.tar\.gz)|(?:帮我|给我|直接)\s*(?:安?装|导入)|\b(?:please\s+install|install\s+(?:this|the|my|attached))\b/i.test(text);
}

export function chatPluginInstallAttachments(messages: readonly ChatMessage[]) {
  const packages = new Map<string, string>();
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') continue;
    for (const attachment of message.attachments) {
      const name = readableChatAttachmentName(attachment);
      if (!name || !/\.(?:tgz|tar\.gz)$/i.test(name)) continue;
      const id = chatDshFileReference(attachment) || attachment.id;
      if (!packages.has(id)) packages.set(id, name);
    }
    if (packages.size >= 12) break;
  }
  return packages;
}

export async function installChatPlugin(conversationId: string, attachmentId: string) {
  const result = await invoke<{ application: 'applied' | 'already-installed' | 'restart-required' | 'overridden'; name: string; version: string; enabled?: boolean; restartReason?: string }>(
    'desktop_harness_capability', { conversationId, request: { operation: 'plugin_install_chat_attachment', attachmentId } },
  );
  window.dispatchEvent(new Event(drawerBundlesChanged));
  return result;
}
