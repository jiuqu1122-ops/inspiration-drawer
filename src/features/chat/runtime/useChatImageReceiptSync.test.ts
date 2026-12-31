import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  subscribeToChatImageRestores, subscribeToSavedChatOriginals, trackChatImageCache,
} from '../../generatedImageCache';
import { getGeneratedMediaFromToolCall, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import { getChatAccountScope, setChatAccountScope } from '../storage/chatAccountScope';
import { upsertChatToolCall } from '../storage/chatStorage';
import { createKeyedSerialTaskQueue } from './chatModelSelection';
import { downloadChatOriginal } from './chatGeneratedImageAsset';
import { createChatImageReceiptSync } from './useChatImageReceiptSync';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => 'asset:' + path }));
vi.mock('../storage/chatStorage', () => ({ upsertChatToolCall: vi.fn(async call => call) }));

const url = (name: string) => 'https://api.unmind.art/v1/ai/image-results/' + name + '.png';
const image = (name: string) => ({ id: name, assetId: 'asset-' + name, url: url(name) });
const subscriptions: Array<() => void> = [];
beforeEach(() => setChatAccountScope('a'));
afterEach(() => {
  subscriptions.splice(0).forEach(stop => stop());
  setChatAccountScope(null);
  vi.clearAllMocks();
});

function fixture(receipt: unknown, toolName = 'generate_image') {
  const owner = getChatAccountScope();
  const call: ChatToolCall = { id: 'tool', messageId: 'reply', createdAt: 1,
    toolName, status: 'completed', argumentsJson: '{}', resultJson: JSON.stringify(receipt) };
  const message: ChatMessage = { id: 'reply', conversationId: 'original', role: 'assistant', content: '',
    status: 'completed', createdAt: 1, attachments: [], toolCalls: [call] };
  const cache = { current: new Map([[message.id, message]]) };
  const queue = createKeyedSerialTaskQueue();
  const sync = createChatImageReceiptSync(cache, () => owner === getChatAccountScope(),
    (id, update) => cache.current.set(id, update(cache.current.get(id)!)), queue);
  subscriptions.push(subscribeToSavedChatOriginals(sync.accept));
  return { cache: cache.current, message, sync, drain: () => queue(message.id, async () => {}),
    media: () => getGeneratedMediaFromToolCall(cache.current.get(message.id)!.toolCalls[0]) };
}

it('persists out-of-order variant downloads after switching chats without requiring an asset row', async () => {
  const first = image('first');
  const second = image('second');
  const other = { ...image('other'), path: 'kept.png' };
  const { cache, message, drain, media } = fixture({ total: 3, results: [
    { variantIndex: 0, media: [first] }, { variantIndex: 1, media: [second] }, { variantIndex: 2, media: [other] },
  ] }, 'generate_image_variants');
  const completions: Array<(path: string) => void> = [];
  vi.mocked(invoke).mockImplementation(() => new Promise(resolve => completions.push(resolve)));
  const downloads = [first, second].map(item => downloadChatOriginal(item.assetId, item.url));
  const active = { ...message, conversationId: 'switched', id: 'next', toolCalls: [] };
  cache.set(active.id, active);
  completions[1]('second.png');
  completions[0]('first.png');
  await Promise.all(downloads);
  await drain();
  expect(media().map(item => item.path)).toEqual(['first.png', 'second.png', 'kept.png']);
  const stored = vi.mocked(upsertChatToolCall).mock.lastCall![0];
  expect(stored.messageId).toBe('reply');
  expect(getGeneratedMediaFromToolCall(JSON.parse(JSON.stringify(stored)))).toEqual(media());
  expect(cache.get(active.id)).toBe(active);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(vi.mocked(invoke).mock.calls.every(([name]) => name === 'cache_web_image')).toBe(true);
});

it('serializes concurrent saves without writing a stale sibling over a later completion', async () => {
  const { sync, drain } = fixture({ media: [image('a'), image('b')] });
  let release!: () => void;
  vi.mocked(upsertChatToolCall).mockImplementationOnce(call => new Promise(resolve => { release = () => resolve(call); }));
  sync.accept({ id: 'asset-a', source: url('a'), path: 'a.png' });
  await vi.waitFor(() => expect(upsertChatToolCall).toHaveBeenCalledOnce());
  sync.accept({ id: 'asset-b', source: url('b'), path: 'b.png' });
  expect(upsertChatToolCall).toHaveBeenCalledOnce();
  release();
  await drain();
  expect(getGeneratedMediaFromToolCall(vi.mocked(upsertChatToolCall).mock.lastCall![0])
    .map(item => item.path)).toEqual(['a.png', 'b.png']);
});

it('saves old media-only and nested outputs without recreating deleted drawer entries', async () => {
  const item = { id: 'legacy', sourceUrl: url('legacy') };
  const { drain, media } = fixture({ results: [{ outputs: [item] }] }, 'batch_image_operation');
  const onDrawer = vi.fn();
  subscriptions.push(subscribeToChatImageRestores(onDrawer));
  vi.mocked(invoke).mockResolvedValueOnce('legacy.png');
  await downloadChatOriginal(undefined, item.sourceUrl, undefined, item);
  await drain();
  expect(media()[0]).toMatchObject({ id: 'legacy', path: 'legacy.png', url: item.sourceUrl });
  expect(onDrawer).not.toHaveBeenCalled();
});

it('accepts the exact old path only, and ignores replacement sources and unrelated files', async () => {
  const old = { id: 'old', drawerItemId: 'asset-old', url: 'https://asset.localhost/missing.png', path: 'old.png' };
  const { sync, drain, media } = fixture({ outputs: [old, image('other')] }, 'edit_image');
  sync.accept({ id: 'asset-old', source: url('old'), path: 'wrong.png' });
  sync.accept({ id: 'asset-other', source: url('different'), path: 'wrong.png' });
  expect(upsertChatToolCall).not.toHaveBeenCalled();
  sync.accept({ id: 'asset-old', source: url('old'), oldPath: old.path, path: 'new.png' });
  sync.accept({ id: 'asset-old', source: url('old'), oldPath: old.path, path: 'late.png' });
  await drain();
  expect(media()[0]).toMatchObject({ path: 'new.png', url: url('old') });
  expect(media()[1].path).toBeUndefined();
  expect(upsertChatToolCall).toHaveBeenCalledOnce();
});

it('merges a late native transfer only after a streaming reply settles, retaining its final receipt', async () => {
  const { sync, message, drain } = fixture({ media: [image('early')] });
  message.status = 'streaming';
  trackChatImageCache('asset-early', url('early'), Promise.resolve('late.png'));
  await drain();
  expect(upsertChatToolCall).not.toHaveBeenCalled();
  message.status = 'completed';
  message.toolCalls[0].resultJson = JSON.stringify({ media: [image('early'), image('extra')], succeeded: 2 });
  sync.flush();
  await drain();
  expect(JSON.parse(vi.mocked(upsertChatToolCall).mock.lastCall![0].resultJson!)).toEqual({
    media: [{ ...image('early'), path: 'late.png' }, image('extra')], succeeded: 2,
  });
});

it('does not publish a download to a different account or let it reuse the old transfer', async () => {
  const { drain, media } = fixture({ media: [image('first')] });
  const onDrawer = vi.fn();
  subscriptions.push(subscribeToChatImageRestores(onDrawer));
  let finish!: (value: string) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce('b.png');
  const first = downloadChatOriginal('asset-first', url('first'));
  setChatAccountScope('b');
  const second = downloadChatOriginal('asset-first', url('first'));
  finish('a.png');
  expect(await Promise.all([first, second])).toEqual(['', 'b.png']);
  await drain();
  expect(media()[0].path).toBeUndefined();
  expect(upsertChatToolCall).not.toHaveBeenCalled();
  expect(onDrawer).toHaveBeenCalledOnce();
  expect(onDrawer.mock.calls[0][2].path).toBe('b.png');
});

it.each(['deleted', 'replaced', 'account switched'])('skips queued writes once a reply is %s', async state => {
  const { cache, message, sync, drain } = fixture({ media: [image('first')] });
  sync.accept({ id: 'asset-first', source: url('first'), path: 'first.png' });
  if (state === 'deleted') cache.delete(message.id);
  if (state === 'replaced') cache.set(message.id, { ...message, toolCalls: [] });
  if (state === 'account switched') setChatAccountScope('b');
  await drain();
  expect(upsertChatToolCall).not.toHaveBeenCalled();
});

it('never guesses the recipient when a historical job repeats the same ID and URL', async () => {
  const { media, sync, drain } = fixture({ media: [image('same'), image('same')] });
  sync.accept({ id: 'asset-same', source: url('same'), path: 'ambiguous.png' });
  await drain();
  expect(media().map(item => item.path)).toEqual([undefined, undefined]);
  expect(upsertChatToolCall).not.toHaveBeenCalled();
});
