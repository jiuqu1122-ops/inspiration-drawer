import { invoke } from '@tauri-apps/api/core';
import { chatModuleApiScopes } from '../../drawer/drawerNativeExtensions';
import { useWorkbenchRequests, type NativeModuleRequest } from '../../drawer/workbenchModuleApi';
import type { ChatConversation } from '../model/chatTypes';
import { chatConversationInScope, listArchivedChatConversations, listChatMessages } from '../storage/chatStorage';
import { readChatHistoryPreferences } from '../storage/chatWorkbenchHistoryPreferences';
import { projectSearch } from '../tools/chatProjectSearch';
import { callProjectTerminal } from '../tools/dshProjectTerminal';
import { readWorkspacePreferences, resolveWorkspacePermission } from './chatWorkspace';
import type { useChatRuntime } from './useChatRuntime';

type Request = NativeModuleRequest<typeof chatModuleApiScopes[number]>;
type Runtime = Pick<ReturnType<typeof useChatRuntime>, 'getConversationState' | 'newConversation' | 'selectConversation' |
  'renameConversation' | 'archiveConversation' | 'restoreConversation' | 'sendMessage' | 'stop' | 'setConversationModel' | 'isConversationBusy'>;
type Context = {
  runtime: Runtime;
  model: string;
  models: readonly string[];
  bindProject: (id: string, name: string) => Promise<void>;
  showSession: () => void;
};

const sessionPublic = ({ id, title, model, createdAt, updatedAt }: ChatConversation) => ({ id, title, model, createdAt, updatedAt });

function submitPrompt(runtime: Runtime, id: string | undefined, text: string, model?: string) {
  return new Promise((resolve, reject) => {
    void runtime.sendMessage(text, [], model, resolve, undefined, 'desktop', id || undefined).then(() => {
      reject(new Error('当前会话暂时无法提交消息。'));
    }, reject);
  });
}

export async function executeNativeChatRequest({ scope, action, args }: Request, context: Context) {
  const { runtime, model, models } = context;
  const { activeConversationId, conversations } = runtime.getConversationState();
  const requestedSession = args.id as string | undefined;
  const conversationId = requestedSession ?? activeConversationId;
  const conversation = conversations.find(item => item.id === conversationId && !item.archived);
  const requireSession = () => {
    if (!conversation) throw new Error('请先选择灵感 Harness 的会话。');
    return conversation;
  };
  const project = () => invoke<string | null>('desktop_harness_project', { conversationId });

  switch (scope) {
    case 'sessions': {
      switch (action) {
        case 'list': {
          const query = (args.query as string | undefined)?.trim().toLocaleLowerCase();
          const offset = (args.offset as number | undefined) ?? 0;
          const rows = conversations.filter(item => !item.archived && (!query || item.title.toLocaleLowerCase().includes(query)));
          return { items: rows.slice(offset, offset + 50).map(sessionPublic), nextOffset: offset + 50 < rows.length ? offset + 50 : null };
        }
        case 'current': return conversation ? { ...sessionPublic(conversation), busy: runtime.isConversationBusy(conversation.id) } : null;
        case 'create': {
          const created = await runtime.newConversation(args.title as string | undefined);
          context.showSession();
          return sessionPublic(created);
        }
        case 'open':
          await runtime.selectConversation(requireSession().id);
          context.showSession();
          return { opened: runtime.getConversationState().activeConversationId === conversationId };
        case 'rename':
          await runtime.renameConversation(requireSession().id, args.title as string);
          return { id: conversationId };
        case 'archive':
          await runtime.archiveConversation(requireSession().id);
          return { id: conversationId };
        case 'listArchived': {
          const offset = (args.offset as number | undefined) ?? 0;
          const rows = await listArchivedChatConversations(51, offset);
          return { items: rows.slice(0, 50).filter(item => chatConversationInScope(item)).map(sessionPublic),
            nextOffset: rows.length > 50 ? offset + 50 : null };
        }
        case 'restore': {
          for (let offset = 0; ; offset += 100) {
            const rows = await listArchivedChatConversations(100, offset);
            const archived = rows.find(item => item.id === requestedSession && chatConversationInScope(item));
            if (archived) {
              await runtime.restoreConversation(archived);
              return sessionPublic(archived);
            }
            if (rows.length < 100) throw new Error('找不到归档会话。');
          }
        }
        case 'history': {
          const page = await listChatMessages(requireSession().id, {
            limit: 20, beforeCreatedAt: args.beforeCreatedAt as number | undefined, beforeId: args.beforeId as string | undefined,
          });
          return {
            ...page,
            messages: page.messages.map(({ id, role, content, status, createdAt }) => ({
              id, role, content: status === 'error' ? '这次请求未完成。' : content.slice(0, 2400), status, createdAt,
            })),
          };
        }
        case 'prompt': {
          if (conversationId) requireSession();
          return submitPrompt(runtime, conversationId, args.text as string, conversation?.model || model);
        }
        case 'stop':
          await runtime.stop(requireSession().id);
          return { id: conversationId };
      }
      break;
    }
    case 'workspaces': {
      const preferences = readChatHistoryPreferences();
      if (action === 'list') return preferences.projects.slice(0, 200).map(name => ({ name, hasFolder: Boolean(preferences.projectFolders[name]) }));
      if (action === 'current') return conversation ? {
        name: preferences.assignment[conversation.id] || null, hasFolder: Boolean(await project()),
        permission: await resolveWorkspacePermission(conversation.id, readWorkspacePreferences(conversation.id).planning),
      } : null;
      if (action === 'bind' || action === 'unbind') {
        requireSession();
        const name = action === 'bind' ? args.name as string : '';
        if (action === 'bind' && !preferences.projects.includes(name)) throw new Error('请选择软件里已经添加的项目。');
        await context.bindProject(conversationId, name);
        return { name: name || null, hasFolder: Boolean(await project()) };
      }
      break;
    }
    case 'workspaceFiles': {
      requireSession();
      const path = args.path as string | undefined;
      if (action === 'list') return projectSearch(conversationId, { mode: 'list', path });
      if (action === 'search') return projectSearch(conversationId, { mode: args.mode as 'files' | 'text', path, query: args.query as string });
      if (action === 'read' && path) return projectSearch(conversationId, { mode: 'read', path });
      break;
    }
    case 'terminal':
      requireSession();
      return callProjectTerminal(conversationId, { ...args, operation: action }, new AbortController().signal);
    case 'models':
      if (action === 'list') return [...models];
      if (action === 'current') return conversation?.model || (requestedSession ? null : model || null);
      if (action === 'select') {
        const { id } = requireSession();
        const selected = args.model as string;
        if (!models.includes(selected)) throw new Error('请从当前可用模型中选择。');
        if (!await runtime.setConversationModel(selected, id)) throw new Error('当前会话暂时无法切换模型。');
        return { id, model: selected };
      }
      break;
  }
  throw new Error('此原生操作不可用。');
}

export function useNativeChatPluginApi(enabled: boolean, context: Context) {
  useWorkbenchRequests<Request>(enabled, chatModuleApiScopes, request => executeNativeChatRequest(request, context));
}
