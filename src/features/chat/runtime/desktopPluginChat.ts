import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useRef } from 'react';
import type { useChatRuntime } from './useChatRuntime';
import { readWorkspacePreferences, resolveWorkspacePermission } from './chatWorkspace';

type ChatBridgeRuntime = Pick<ReturnType<typeof useChatRuntime>, 'getConversationState' | 'sendMessage' | 'messagesForConversation'>;
type DesktopChatRequest = { id: string; text: string };
type DesktopChatResult = { status: 'completed' | 'cancelled' | 'error' | 'busy'; text: string };

const capability = <T,>(operation: string, args?: object) => invoke<T>('desktop_harness_capability', { request: { operation, ...args } });

export function usePublishDesktopPluginContext(enabled: boolean, runtime: ChatBridgeRuntime & {
  isConversationBusy(id: string): boolean;
}, model?: string) {
  const latest = useRef({ runtime, model });
  latest.current = { runtime, model };
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: number | undefined;
    const publish = async () => {
      try {
        const { runtime: current, model } = latest.current;
        const { activeConversationId: id } = current.getConversationState();
        if (!id) {
          await capability('plugin_desktop_chat_context', { context: null });
          return;
        }
        const [workspace, permission] = await Promise.all([
          invoke<string | null>('desktop_harness_project', { conversationId: id }).catch(() => null),
          resolveWorkspacePermission(id, readWorkspacePreferences(id).planning),
        ]);
        if (!active || current.getConversationState().activeConversationId !== id) return;
        await capability('plugin_desktop_chat_context', { context: {
          conversationId: id, model: model || null, workspace, permission, busy: current.isConversationBusy(id),
        } });
      } catch { /* Context expires when the workbench is unavailable. */ }
      finally { if (active) timer = window.setTimeout(publish, 1500); }
    };
    void publish();
    return () => { active = false; window.clearTimeout(timer); };
  }, [enabled]);
}

export async function sendDesktopPluginMessage(text: string, runtime: ChatBridgeRuntime, model?: string): Promise<DesktopChatResult> {
  const { activeConversationId } = runtime.getConversationState();
  let receipt: { conversationId: string; assistantMessageId: string } | undefined;
  const sent = await runtime.sendMessage(text, [], model, accepted => { receipt = accepted; }, undefined, 'desktop', activeConversationId);
  if (!receipt) return sent
    ? { status: 'error', text: '主聊天暂时无法提供回复。' }
    : { status: 'busy', text: '当前会话正在处理消息，请等它结束后重试。' };
  const { conversationId, assistantMessageId } = receipt;
  const reply = runtime.messagesForConversation(conversationId).find(message => message.id === assistantMessageId);
  if (!reply || reply.status === 'streaming') return { status: 'error', text: '主聊天暂时无法提供回复。' };
  const answer = reply.content.trim().slice(0, 24_000).replace(/[\uD800-\uDBFF]$/u, '');
  if (reply.status === 'cancelled') return { status: 'cancelled', text: '已停止生成。' };
  if (reply.status === 'error') return { status: 'error', text: '这次请求未完成，详情请查看主聊天。' };
  return answer ? { status: 'completed', text: answer }
    : { status: 'completed', text: '本轮已结束，请在主聊天查看执行结果。' };
}

type PetRuntime = ChatBridgeRuntime & Pick<ReturnType<typeof useChatRuntime>, 'activeConversation' | 'busy' | 'loading'
  | 'pendingQuestion' | 'pendingToolApproval'>;

export function useNativeDesktopPetChat(enabled: boolean, runtime: PetRuntime, model?: string) {
  const latest = useRef({ runtime, model });
  latest.current = { runtime, model };
  const title = runtime.activeConversation?.title ?? '';
  const waiting = Boolean(runtime.pendingQuestion || runtime.pendingToolApproval);
  useEffect(() => {
    if (!enabled) return;
    void invoke('desktop_pet_activity', { activity: { title, busy: runtime.busy, waiting } }).catch(() => {});
  }, [enabled, title, runtime.busy, waiting]);
  useEffect(() => {
    if (!enabled || runtime.loading) return;
    let live = true;
    const receive = async () => {
      if (!live) return;
      const request = await invoke<{ id: string; text: string } | null>('desktop_pet_take_prompt');
      if (!request) return;
      let reply = '主会话暂时无法回复，请到主窗口查看。';
      try {
        const { runtime, model } = latest.current;
        if (live) reply = (await sendDesktopPluginMessage(request.text, runtime, runtime.activeConversation?.model || model)).text;
      } finally {
        await invoke('desktop_pet_answer', { id: request.id, text: reply });
      }
    };
    const onRequest = () => { void receive().catch(() => {}); };
    const subscription = listen('desktop-pet-chat-request', onRequest);
    void subscription.then(onRequest).catch(() => {});
    return () => { live = false; void subscription.then(dispose => dispose()).catch(() => {}); };
  }, [enabled, runtime.loading]);
}

export function useDesktopPluginChat(enabled: boolean, loading: boolean, runtime: ChatBridgeRuntime, model?: string) {
  const latest = useRef({ runtime, model });
  latest.current = { runtime, model };
  useEffect(() => {
    if (!enabled || loading) return;
    let subscribed = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const request = await capability<DesktopChatRequest | null>('plugin_desktop_chat_claim');
        if (!request) return;
        const { runtime: activeRuntime, model: activeModel } = latest.current;
        let result: DesktopChatResult;
        try {
          result = subscribed ? await sendDesktopPluginMessage(request.text, activeRuntime, activeModel)
            : { status: 'error', text: '桌宠聊天已停用。' };
        } catch (error) {
          console.warn('桌宠聊天请求失败', error);
          result = { status: 'error', text: '这次请求未完成，详情请查看主聊天。' };
        }
        await capability('plugin_desktop_chat_result', { turnId: request.id, ...result });
      } catch (error) {
        console.warn('桌宠聊天连接失败', error);
      } finally {
        if (subscribed) timer = window.setTimeout(poll, 700);
      }
    };
    void poll();
    return () => { subscribed = false; window.clearTimeout(timer); };
  }, [enabled, loading]);
}
