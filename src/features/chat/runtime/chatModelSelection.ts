export const normalizeChatModelSelection = (value?: string | null) => (
  String(value || '').trim()
);

export const CHAT_AUTOMATIC_MODEL = 'default';

const CHAT_AUTOMATIC_MODEL_ALIASES = new Set([
  'unmind-agent',
  'auto',
  'default',
  'recommended',
]);

export const isAutomaticChatModel = (value?: string | null) => (
  CHAT_AUTOMATIC_MODEL_ALIASES.has(normalizeChatModelSelection(value).toLowerCase())
);

export const normalizeSupportedChatModel = (value?: string | null) => (
  isAutomaticChatModel(value)
    ? CHAT_AUTOMATIC_MODEL
    : normalizeChatModelSelection(value)
);

export const resolveAvailableChatModels = (
  models: string[],
  currentModel?: string | null,
) => {
  const available: string[] = [];
  const seen = new Set<string>();
  models.forEach(value => {
    const model = normalizeSupportedChatModel(value);
    const key = model.toLowerCase();
    if (!model || isAutomaticChatModel(model) || seen.has(key)) return;
    seen.add(key);
    available.push(model);
  });

  const current = normalizeSupportedChatModel(currentModel);
  return !models.length && current && !isAutomaticChatModel(current) ? [current] : available;
};

const lastModelKey = 'drawer_chat_last_selected_model_v1';
const lastModelChanged = 'drawer-chat-model-changed';

export function readLastChatModel() {
  try { return localStorage.getItem(lastModelKey) ?? ''; }
  catch { return ''; }
}

// Capture the shared default when creating a chat. An existing conversation owns
// its model, even if a later selection in a different chat changes that default.
export function newDesktopChatModel(configured: string, models?: string[]) {
  const remembered = readLastChatModel();
  const available = resolveAvailableChatModels(models ?? [], remembered);
  const last = available.find(model => model.toLowerCase() === remembered.toLowerCase());
  return last || ((!configured || isAutomaticChatModel(configured)) && available[0]) || configured;
}

export function rememberChatModel(value: string) {
  const model = normalizeChatModelSelection(value);
  if (!model || isAutomaticChatModel(model)) return;
  try { localStorage.setItem(lastModelKey, model); }
  catch { return; }
  window.dispatchEvent(new Event(lastModelChanged));
}

export function subscribeLastChatModel(notify: () => void) {
  window.addEventListener(lastModelChanged, notify);
  window.addEventListener('storage', notify);
  return () => {
    window.removeEventListener(lastModelChanged, notify);
    window.removeEventListener('storage', notify);
  };
}

export const resolveChatRequestModel = (
  selectedModel?: string | null,
  conversationModel?: string | null,
  fallbackModel?: string | null,
) => (
  normalizeChatModelSelection(selectedModel)
  || normalizeChatModelSelection(conversationModel)
  || normalizeChatModelSelection(fallbackModel)
  || CHAT_AUTOMATIC_MODEL
);

export type KeyedSerialTaskQueue = <T>(key: string, task: () => Promise<T>) => Promise<T>;

export const createKeyedSerialTaskQueue = (): KeyedSerialTaskQueue => {
  const tails = new Map<string, Promise<void>>();

  return <T>(key: string, task: () => Promise<T>) => {
    const previous = tails.get(key) || Promise.resolve();
    const result = previous.catch(() => undefined).then(task);
    const tail = result.then(() => undefined, () => undefined);
    tails.set(key, tail);
    void tail.finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
};
