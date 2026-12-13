import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_AGENT_SETTINGS, DEFAULT_AGENT_SYSTEM_PROMPT, createAgentConversation, createAgentId,
  isBuiltInAgentSystemPrompt,
  type AgentCanvasContext, type AgentCanvasToolExecutor, type AgentCanvasVisualReference,
  type AgentChatMessage, type AgentConversation, type AgentProvider, type AgentSettings,
  type WorkflowResultCardData,
} from './agentModel';
import { clearStoredAgentConversations, readActiveAgentConversationId, readAgentConversations, writeAgentConversations } from './agentStorage';
import { upsertWorkflowResultMessage } from './workflowResult';
import { scheduleCloudAccountQuotaRefresh } from './cloudAccountQuotaRefresh';
import { resolvePromptOptimizationRouting } from './internalAgentCapabilityRouting';
import { runDshTurn } from './chat/runtime/dshTurnClient';
import { resolveValidAgentModel } from './chat/runtime/agentModelResolution';

type RuntimeOptions = {
  getContext: () => AgentCanvasContext;
  getActiveDraft?: () => import('./appAgent/workflows/workflowRecipeTypes').WorkflowRecipeDraft | null;
  prepareVisualReferences?: (
    context: AgentCanvasContext,
    provider: AgentProvider,
  ) => Promise<AgentCanvasVisualReference[]>;
  executeTool: AgentCanvasToolExecutor;
  onNotice?: (message: string) => void;
  onWalletSettlementComplete?: () => void;
};

type ChatPreferences = Pick<AgentSettings, 'apiModel' | 'systemPrompt' | 'approvalMode' | 'retainHistory'>;

function chatPreferences(value: unknown): ChatPreferences {
  const saved = value && typeof value === 'object' ? value as Partial<ChatPreferences> : {};
  const prompt = typeof saved.systemPrompt === 'string' ? saved.systemPrompt : '';
  return {
    apiModel: typeof saved.apiModel === 'string' && saved.apiModel.trim() ? saved.apiModel.trim() : DEFAULT_AGENT_SETTINGS.apiModel,
    systemPrompt: isBuiltInAgentSystemPrompt(prompt) ? DEFAULT_AGENT_SYSTEM_PROMPT : prompt,
    approvalMode: saved.approvalMode === 'auto' ? 'auto' : 'ask',
    retainHistory: typeof saved.retainHistory === 'boolean' ? saved.retainHistory : DEFAULT_AGENT_SETTINGS.retainHistory,
  };
}

const normalizeAgentSettings = (value: unknown): AgentSettings => ({ ...DEFAULT_AGENT_SETTINGS, ...chatPreferences(value) });

// ChatHost owns conversations. This bridge supplies product actions, account settings and legacy workflow cards.
export function useCanvasAgentRuntime(options: RuntimeOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const initialConversationsRef = useRef<AgentConversation[] | null>(null);
  if (!initialConversationsRef.current) {
    const stored = readAgentConversations();
    initialConversationsRef.current = stored.length > 0
      ? stored
      : [createAgentConversation(DEFAULT_AGENT_SETTINGS.provider)];
  }
  const initialConversations = initialConversationsRef.current;
  const storedActiveId = readActiveAgentConversationId();
  const initialActiveId = initialConversations.some(item => item.id === storedActiveId)
    ? storedActiveId
    : initialConversations[0].id;

  const [settings, setSettings] = useState<AgentSettings>(DEFAULT_AGENT_SETTINGS);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [conversations, setConversations] = useState<AgentConversation[]>(initialConversations);
  const conversationsRef = useRef(conversations);
  const settingsRef = useRef(settings);
  const activeConversationIdRef = useRef(initialActiveId);
  useEffect(() => { settingsRef.current = settings; }, [settings]);
  useEffect(() => { conversationsRef.current = conversations; }, [conversations]);
  const commitConversations = useCallback((updater: (current: AgentConversation[]) => AgentConversation[]) => {
    setConversations(current => {
      const next = updater(current);
      conversationsRef.current = next;
      return next;
    });
  }, []);

  const patchConversation = useCallback((
    conversationId: string,
    updater: (conversation: AgentConversation) => AgentConversation,
  ) => {
    commitConversations(current => current.map(conversation => (
      conversation.id === conversationId ? updater(conversation) : conversation
    )));
  }, [commitConversations]);

  const refreshSettings = useCallback(async () => {
    setSettingsLoading(true);
    try {
      const next = normalizeAgentSettings(await invoke('agent_load_settings'));
      settingsRef.current = next;
      setSettings(next);
      return next;
    } finally {
      setSettingsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshSettings().catch(error => {
      optionsRef.current.onNotice?.(`读取 Agent 设置失败：${String(error)}`);
    });
  }, [refreshSettings]);

  const historyStorageFailure = useRef<'write' | 'clear' | null>(null);
  useEffect(() => {
    if (settingsLoading) return;
    const operation = settings.retainHistory ? 'write' : 'clear';
    try {
      if (settings.retainHistory) writeAgentConversations(conversations);
      else clearStoredAgentConversations();
      historyStorageFailure.current = null;
    } catch {
      if (historyStorageFailure.current === operation) return;
      historyStorageFailure.current = operation;
      optionsRef.current.onNotice?.(settings.retainHistory
        ? '画布工作流历史暂时无法保存，本次进度仍在当前窗口中。'
        : '本机存储暂时不可用，之前保存的画布工作流历史未能清除。');
    }
  }, [conversations, settings.retainHistory, settingsLoading]);

  const appendWorkflowResult = useCallback((result: WorkflowResultCardData) => {
    const preferredConversationId = activeConversationIdRef.current;
    const conversationId = conversationsRef.current.some(item => item.id === preferredConversationId)
      ? preferredConversationId
      : conversationsRef.current[0]?.id;
    if (!conversationId) return;
    const timestamp = Date.now();
    const resultMessage: AgentChatMessage = {
      id: createAgentId('agent-workflow-result'),
      role: 'agent',
      type: 'workflow_result',
      content: result.summary,
      timestamp,
      status: result.status === 'running'
        ? 'streaming'
        : result.status === 'error'
          ? 'error'
          : 'completed',
      error: result.error,
      workflowResult: result,
    };
    patchConversation(conversationId, conversation => ({
      ...conversation,
      updatedAt: timestamp,
      messages: upsertWorkflowResultMessage(conversation.messages, resultMessage),
    }));
  }, [patchConversation]);

  const optimizingTargets = useRef(new Set<string>());
  const optimizePrompt = useCallback(async (content: string, mediaType: 'image' | 'video', targetId: string,
    accept: (text: string) => Promise<void> | void) => {
    const text = content.trim();
    if (!text) return '';
    const routing = resolvePromptOptimizationRouting(settingsRef.current);
    if (!routing.allowed) {
      throw new Error('提示词优化需要先在 Agent 设置中切换到 API 模式');
    }

    const requestId = createAgentId('prompt-optimize');
    const mediaInstruction = mediaType === 'video'
      ? '这是视频生成提示词。补充并组织主体、动作与时间节奏、镜头运动、景别、运镜速度、场景、光线和视觉风格；不要凭空改变用户意图。'
      : '这是图片生成提示词。补充并组织主体、构图、视角、材质、光线、色彩、背景和视觉风格；不要凭空改变用户意图。';
    const { requestedModel } = resolveValidAgentModel({ savedModel: routing.savedModel, usageContext: routing.usageContext });
    if (optimizingTargets.current.has(targetId)) throw new Error('该节点正在优化提示词');
    optimizingTargets.current.add(targetId);
    try {
      const result = await runDshTurn({
        conversationId: 'canvas-prompt:' + targetId,
        request: {
          requestId, model: requestedModel || 'default', usageContext: routing.usageContext, tools: [], stream: false,
          messages: [
            { role: 'system', content: ['你是专业的生成式媒体提示词优化器。', mediaInstruction,
              '保留原提示词的主体、核心动作和风格方向。沿用原提示词的语言，只返回优化后的提示词。'].join('\n') },
            { role: 'user', content: text },
          ],
        },
        onTool: async () => { throw new Error('提示词优化不执行工具'); },
        onRound: async receipt => {
          if (receipt.toolCalls.length || !receipt.content.trim()) throw new Error('没有收到优化后的提示词');
          await accept(receipt.content.trim());
        },
      });
      if (routing.usesCloudWallet) {
        optionsRef.current.onWalletSettlementComplete?.();
        scheduleCloudAccountQuotaRefresh();
      }
      return result.content.trim();
    } finally {
      optimizingTargets.current.delete(targetId);
    }
  }, []);

  const saveSettings = useCallback(async (preferences: ChatPreferences) => {
    const saved = normalizeAgentSettings(await invoke('agent_save_settings', { input: chatPreferences(preferences) }));
    settingsRef.current = saved;
    setSettings(saved);
    return saved;
  }, []);

  const listOpenAiModels = useCallback(async () => {
    return invoke<string[]>('agent_list_openai_models');
  }, []);

  const executeExternalTool = useCallback<AgentCanvasToolExecutor>((name, args, execution) => (
    optionsRef.current.executeTool(name, args, execution)
  ), []);

  return {
    settings,
    settingsLoading,
    saveSettings,
    refreshSettings,
    listOpenAiModels,
    optimizePrompt,
    executeExternalTool,
    appendWorkflowResult,
  };
}
