// Only used for read-only lookups. A timeout must never resubmit a model
// request, repeat a tool, or create a new assistant message.
export function waitForChatLookup<T>(signal: AbortSignal, lookup: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    lookup().then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

export function chatLookupDelay(signal: AbortSignal, attempt: number, retryAfterMs = 0): Promise<void> {
  signal.throwIfAborted();
  const backoff = Math.min(30_000, 2_000 * 2 ** Math.min(attempt, 4));
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, Math.max(backoff, retryAfterMs));
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// The native lookup only returns these messages for retryable transport
// failures. In particular an explicit refusal or Retry-After has a different code.
export function isTransientChatBudgetFailure(error: unknown) {
  const text = error instanceof Error ? error.message : error;
  return typeof text === 'string' && /^MODEL_CONTEXT_UNAVAILABLE:\s*(?:模型容量查询暂时不可用(?:（HTTP (?:408|502|503|504)）)?；未提交模型请求|模型容量回执读取中断)[。.]?$/u.test(text);
}
