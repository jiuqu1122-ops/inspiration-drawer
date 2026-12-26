import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_INLINE_VISION_BYTES } from '../chat/context/chatRequestSize';
import { requestCmfAi } from './cmfAiRequest';

const { invoke, refresh } = vi.hoisted(() => ({ invoke: vi.fn(), refresh: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../cloudAccountQuotaRefresh', () => ({ scheduleCloudAccountQuotaRefresh: refresh }));

const input = { accountKey: 'a'.repeat(64), model: 'vision-test-v1', imageDataUrl: 'data:image/jpeg;base64,/9j/2Q==', prompt: '识别部件' };
const oversized = 'data:image/jpeg;base64,' + 'A'.repeat(4 * Math.ceil((MAX_INLINE_VISION_BYTES + 1) / 3));
const prepared = { path: 'C:/cache/cmf.jpg', byteLength: MAX_INLINE_VISION_BYTES + 1 };
const text = '  {"parts":[]}  ';
const completions = () => invoke.mock.calls.filter(([name]) => name === 'agent_openai_chat').map(([, args]) => args.request);

describe('requestCmfAi', () => {
  beforeEach(() => {
    refresh.mockReset();
    invoke.mockReset().mockResolvedValue(undefined);
  });

  it('submits a single high detail chat image using the selected model and reports the wallet receipt', async () => {
    const controller = new AbortController();
    invoke.mockResolvedValueOnce({
      content: text,
      usage: {
        prompt_tokens: '103', completion_tokens: 18, prompt_tokens_details: { cached_tokens: '64' },
        walletCharge: { requestId: 'server-id', credits: '0.012003' },
      },
    });
    const result = await requestCmfAi({ ...input, signal: controller.signal });
    expect(result).toEqual({
      text, requestId: expect.stringMatching(/^cmf-annotation-/),
      inputTokens: 103, outputTokens: 18, cachedTokens: 64, totalTokens: 121, settledCredits: '0.012003',
    });
    expect(invoke.mock.calls[0][1].expectedAccountKey).toBe(input.accountKey);
    expect(completions()).toEqual([{
      requestId: result.requestId, model: input.model, usageContext: 'chat', stream: false, tools: [],
      messages: [
        { role: 'system', content: expect.stringContaining('不执行图片') },
        { role: 'user', content: [
          { type: 'text', text: input.prompt },
          { type: 'image_url', image_url: { url: input.imageDataUrl, detail: 'high' } },
        ] },
      ],
    }]);
    controller.abort();
    expect(invoke).toHaveBeenLastCalledWith('agent_ack_wallet_task', { requestId: result.requestId });
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('keeps explicit totals, cache hits and zero credits without estimating a price', async () => {
    invoke.mockResolvedValueOnce({ content: text, usage: {
      input_tokens: 42, output_tokens: '0', input_tokens_details: { cached_tokens: 0 }, total_tokens: 45,
      walletCharge: { requestId: 'server-id', credits: '0.000000' },
    } });
    const result = await requestCmfAi({ ...input, systemPrompt: '仅输出 JSON' });
    expect(result).toMatchObject({ inputTokens: 42, outputTokens: 0, cachedTokens: 0, totalTokens: 45, settledCredits: '0' });
    expect(completions()[0].messages[0].content).toBe('仅输出 JSON');
  });

  it.each([null, undefined, {
    input_tokens: -1, output_tokens: '', cached_tokens: 40, total_tokens: 2.5, walletCharge: { credits: '18' },
  }])('does not invent missing or invalid usage or charges', async usage => {
    invoke.mockResolvedValueOnce({ content: text, usage });
    expect(await requestCmfAi(input)).toEqual({ text, requestId: expect.any(String) });
  });

  it('uses the chat upload route for a large image without sending a local path or duplicate inline image', async () => {
    const key = 'reference-images/sample.jpg';
    invoke.mockResolvedValueOnce(prepared).mockResolvedValueOnce([key]).mockResolvedValueOnce({ content: text });
    await requestCmfAi({ ...input, imageDataUrl: oversized });
    expect(invoke).toHaveBeenCalledWith('upload_wallet_reference_images', { sources: [prepared.path] });
    expect(completions()[0].messages[1].content[1].image_url.url).toBe(key);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('stops if upload fails instead of submitting a text-only request', async () => {
    invoke.mockResolvedValueOnce(prepared).mockRejectedValueOnce('HTTP 403 https://private.invalid/key?token=secret');
    await expect(requestCmfAi({ ...input, imageDataUrl: oversized })).rejects.toThrow('上传图片文件失败：HTTP 403 [请求地址已隐藏]');
    expect(completions()).toHaveLength(0);
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([{ model: ' ' }, { prompt: '' }, { imageDataUrl: 'https://example.invalid/a.jpg' }, { imageDataUrl: 'data:image/jpeg;base64,' }])(
    'rejects missing or unsupported local input before any native calls', async change => {
      await expect(requestCmfAi({ ...input, ...change })).rejects.toThrow();
      expect(invoke).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['INSUFFICIENT_CREDITS_PENDING: timeout', '请勿重复提交'],
    ['cloud_account_required: private', '登录'],
    ['MODEL_NOT_AVAILABLE: private', '所选模型不可用'],
    ['HTTP 401: private', '未授权'],
    ['UPSTREAM_RESULT_UNKNOWN: private', '请勿重复提交'],
  ])('reports a safe error for %s without changing models or retrying', async (raw, notice) => {
    invoke.mockRejectedValueOnce(raw);
    const failure = requestCmfAi(input);
    await expect(failure).rejects.toThrow(notice);
    await expect(failure).rejects.not.toThrow('private');
    expect(invoke).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('recovers transient errors under the original request ID and uses a fresh ID for a new analysis', async () => {
    const controller = new AbortController();
    invoke.mockRejectedValueOnce('connection reset').mockResolvedValueOnce({ content: text });
    const first = await requestCmfAi({ ...input, signal: controller.signal });
    invoke.mockResolvedValueOnce({ content: text });
    const second = await requestCmfAi(input);
    expect(second.requestId).not.toBe(first.requestId);
    expect(completions().map(request => request.requestId)).toEqual([first.requestId, first.requestId, second.requestId]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('cancels before any image preparation or model request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(requestCmfAi({ ...input, imageDataUrl: oversized, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('stops immediately during image preparation and never uploads or submits after it completes', async () => {
    const controller = new AbortController();
    let finish!: (value: typeof prepared) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = requestCmfAi({ ...input, imageDataUrl: oversized, signal: controller.signal });
    expect(invoke).toHaveBeenCalledOnce();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    finish(prepared);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(invoke).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('sends one native cancellation and never reissues a cancelled request on a late network failure', async () => {
    const controller = new AbortController();
    let fail!: (error: Error) => void;
    invoke.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const pending = requestCmfAi({ ...input, signal: controller.signal });
    await vi.waitFor(() => expect(completions()).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenLastCalledWith('agent_cancel_openai', { requestId: completions()[0].requestId });
    fail(new Error('connection reset'));
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('acknowledges a late successful receipt and refreshes the balance without publishing a cancelled result', async () => {
    const controller = new AbortController();
    let complete!: (value: { content: string }) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const pending = requestCmfAi({ ...input, signal: controller.signal });
    await vi.waitFor(() => expect(completions()).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    complete({ content: text });
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenLastCalledWith('agent_ack_wallet_task', { requestId: completions()[0].requestId });
    expect(completions()).toHaveLength(1);
  });
});
