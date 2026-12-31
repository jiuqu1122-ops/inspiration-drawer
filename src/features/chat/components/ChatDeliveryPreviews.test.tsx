import { invoke } from '@tauri-apps/api/core';
import { writeFile } from '@tauri-apps/plugin-fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveResultAs } from '../../settings/saveResultAs';
import type { ChatGeneratedMedia, ChatMessage as Message, ChatToolCall } from '../model/chatTypes';
import { ChatImageGallery } from './ChatImageGallery';
import { ChatGeneratedImageCard } from './ChatGeneratedImageCard';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import { ChatImageCheckGroup } from './ChatImageCheckGroup';
import * as storedPreviews from '../storage/mediaReadPreviews';
import { notifyCachedChatImage, subscribeToChatImageRestores, trackChatImageCache } from '../../generatedImageCache';
import { ChatMessage } from './ChatMessage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => 'asset:' + path }));
vi.mock('../../settings/saveResultAs', () => ({ saveResultAs: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ writeFile: vi.fn() }));

// Mount the actual message and gallery with a small host for React effects
// and delegated events. Native image requests stay controllable in the test.
class ElementFixture extends EventTarget {
  nodeType = 1;
  ownerDocument = document;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode?: ElementFixture;
  children: ElementFixture[] = [];
  attributes: Record<string, string> = {};
  tagName: string;
  nodeName: string;
  style = {};
  src = '';
  textContent = '';
  set nodeValue(value: string) { this.textContent = value; }
  get nodeValue() { return this.textContent; }
  open = false;
  constructor(name: string) { super(); this.nodeName = this.tagName = name.toUpperCase(); }
  showModal() { this.open = true; }
  focus() {}
  close() { this.open = false; }
  get options() { return this.children; }
  setAttribute(name: string, value: string) {
    this.attributes[name] = String(value);
    if (name === 'src') this.src = String(value);
  }
  removeAttribute(name: string) { delete this.attributes[name]; }
  appendChild(item: ElementFixture) { item.parentNode?.removeChild(item); item.parentNode = this; this.children.push(item); }
  insertBefore(item: ElementFixture, next: ElementFixture) { item.parentNode?.removeChild(item); item.parentNode = this; this.children.splice(this.children.indexOf(next), 0, item); }
  removeChild(item: ElementFixture) { this.children.splice(this.children.indexOf(item), 1); item.parentNode = undefined; }
  all(): ElementFixture[] { return [this, ...this.children.flatMap(item => item.all())]; }
}

let host: ElementFixture, root: Root;
const ipc = vi.mocked(invoke);
const show = vi.fn<(item: ChatGeneratedMedia, items?: ChatGeneratedMedia[]) => void>();
beforeEach(() => {
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout, setInterval, clearInterval });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null,
    createElement: (tag: string) => new ElementFixture(tag),
    createElementNS: (ns: string, tag: string) => Object.assign(new ElementFixture(tag), { namespaceURI: ns }),
    createTextNode: (text: string) => Object.assign(new ElementFixture('#text'), { nodeType: 3, textContent: text }),
  });
  Object.assign(win, { document: doc });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = new ElementFixture('div');
  root = createRoot(host as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const click = (label: string) => act(async () => {
  const target = host.all().find(node => node.tagName === 'BUTTON' && (node.attributes['aria-label'] === label
    || node.children.some(child => child.textContent === label)));
  expect(target, label).toBeDefined();
  host.dispatchEvent(Object.defineProperty(new Event('click'), 'target', { value: target }));
});
const photo = (id: string): ChatToolCall => ({
  id, messageId: 'reply', toolName: 'present', argumentsJson: '{}', createdAt: 1, status: 'completed',
  resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'present', files: [
    { name: id + '.jpg', path: 'D:/delivery/' + id + '.jpg', sourcePath: 'C:/work/' + id + '.jpg', bytes: 123,
      mediaType: 'image/jpeg', sha256: id.repeat(64) },
  ] }),
});
const render = (toolCalls: ChatToolCall[], fields?: Partial<Message>) => act(async () => root.render(
  <ChatMessage message={{ id: 'reply', role: 'assistant', createdAt: 1, status: 'streaming', conversationId: 'chat',
    content: '', attachments: [], toolCalls, ...fields }} onPreviewMedia={show} />,
));
const images = () => host.all().filter(element => element.tagName === 'IMG').map(element => element.src);
const hasText = (text: string) => host.all().some(node => node.textContent === text);
function previewViewport() {
  vi.useFakeTimers();
  const observers: ((visible: boolean) => void)[] = [];
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: { isIntersecting: boolean; boundingClientRect: { width: number; height: number } }[]) => void) {}
    observe() { observers.push(isIntersecting => this.callback([{ isIntersecting, boundingClientRect: { width: 132, height: 90 } }])); }
    disconnect() {}
  });
  return (visible: boolean, ...positions: number[]) => act(async () => {
    for (const index of positions) observers[index](visible);
  });
}
const imageFailed = (source: string) => act(async () => {
  const image = host.all().find(node => node.tagName === 'IMG' && node.src === source);
  expect(image, source).toBeDefined();
  image!.dispatchEvent(new Event('error'));
});

function startTransfer(id: string, source: string) {
  let finish!: (path: string) => void;
  let fail!: () => void;
  trackChatImageCache(id, source, new Promise<string>((resolve, reject) => {
    finish = resolve;
    fail = () => reject(new Error('offline'));
  }));
  return { finish, fail };
}

it('waits for the matching native transfer when the preview breaks, then shows its original without a drawer write', async () => {
  const url = 'https://cdn.example/generated-images/loading.png?signature=temporary';
  const stable = 'https://api.unmind.art/v1/ai/image-results/loading.png';
  const media: ChatGeneratedMedia = { id: 'first', type: 'image', assetId: 'loading', url };
  const transfer = startTransfer(media.assetId!, stable);
  ipc.mockResolvedValue(null);
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onPreview={show} onRegenerate={show} />));
  expect(hasText('原图下载中')).toBe(true);
  expect(images()).toEqual([url]);
  await imageFailed(url);
  expect(images()).toEqual([]);
  expect(hasText('原图下载中')).toBe(true);
  expect(hasText('图片暂时无法加载')).toBe(false);
  expect(hasText('重新生成')).toBe(false);
  expect(hasText('重新加载原图')).toBe(false);
  await act(async () => transfer.finish('D:/ready.png'));
  expect(images()).toEqual(['asset:D:/ready.png']);
  expect(hasText('原图下载中')).toBe(false);
  expect(hasText('已保存到素材库')).toBe(true);
  expect(ipc.mock.calls.every(([cmd]) => cmd === 'get_asset_by_id')).toBe(true);
  expect(show).not.toHaveBeenCalled();
  await click('放大预览图片');
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ path: 'D:/ready.png' }));
});

it('keeps the cloud preview on a real download failure and retries only that original, even if failure predates mount', async () => {
  const url = 'https://api.unmind.art/v1/ai/image-results/retry.png';
  const media: ChatGeneratedMedia = { id: 'current', type: 'image', assetId: 'retry', url };
  const transfer = startTransfer(media.assetId!, url);
  await act(async () => transfer.fail());
  let save!: (path: string) => void;
  const pending = new Promise<string>(resolve => { save = resolve; });
  ipc.mockImplementation(async cmd => cmd === 'cache_web_image' ? pending : null);
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onRegenerate={show} />));
  expect(images()).toEqual([url]);
  expect(hasText('原图下载失败')).toBe(true);
  expect(hasText('重新生成')).toBe(false);
  await click('重新下载原图');
  expect(images()).toEqual([url]);
  expect(hasText('原图下载中')).toBe(true);
  expect(hasText('重新下载原图')).toBe(false);
  await act(async () => save('D:/retry.png'));
  expect(images()).toEqual(['asset:D:/retry.png']);
  expect(hasText('已保存到素材库')).toBe(true);
  expect(ipc.mock.calls.filter(([cmd]) => cmd === 'cache_web_image')).toEqual([
    ['cache_web_image', expect.objectContaining({ url, generatedResult: true })],
  ]);
  expect(show).not.toHaveBeenCalled();
});

it('tracks transfer starts after mounting and ignores replaced transfers, other assets and unmounted cards', async () => {
  const url = 'https://api.unmind.art/v1/ai/image-results/old.png';
  const other = 'https://api.unmind.art/v1/ai/image-results/new.png';
  const media: ChatGeneratedMedia = { id: 'current', type: 'image', assetId: 'replaced', url };
  ipc.mockResolvedValue(null);
  const card = (props: Partial<ChatGeneratedMedia>) => act(async () => root.render(<ChatGeneratedImageCard media={{ ...media, ...props }} />));
  await card({});
  expect(hasText('原图下载中')).toBe(false);
  let first!: ReturnType<typeof startTransfer>, second!: ReturnType<typeof startTransfer>;
  await act(async () => { first = startTransfer(media.assetId!, url); });
  expect(hasText('原图下载中')).toBe(true);
  await act(async () => { second = startTransfer(media.assetId!, other); });
  expect(hasText('原图下载中')).toBe(false);
  await card({ assetId: 'other', url: other });
  expect(hasText('原图下载中')).toBe(false);
  await card({ url: other });
  await act(async () => first.finish('D:/old.png'));
  expect(hasText('原图下载中')).toBe(true);
  expect(images()).toEqual([other]);
  await act(async () => root.render(null));
  await act(async () => second.finish('D:/new.png'));
  await card({});
  expect(images()).toEqual([url]);
  expect(hasText('原图下载中')).toBe(false);
  expect(hasText('原图下载失败')).toBe(false);
});

it('shows the active transfer in the gallery and its thumbnail until the original arrives', async () => {
  const url = 'https://api.unmind.art/v1/ai/image-results/gallery.png';
  const media: ChatGeneratedMedia = { id: 'first', type: 'image', assetId: 'gallery', url };
  const transfer = startTransfer(media.assetId!, url);
  ipc.mockResolvedValue(null);
  await act(async () => root.render(<ChatImageGallery images={[media, { id: 'second', type: 'image', path: 'second.png' }]}
    selectedId={media.id} onSelect={vi.fn()} onClose={vi.fn()} onEdit={show} />));
  await imageFailed(url);
  await imageFailed(url);
  expect(hasText('下载中')).toBe(true);
  expect(hasText('原图下载中')).toBe(true);
  expect(hasText('图片暂时无法加载')).toBe(false);
  expect(hasText('无法加载')).toBe(false);
  await act(async () => transfer.finish('D:/full.png'));
  expect(images()).toEqual(['asset:D:/full.png', 'asset:second.png', 'asset:D:/full.png']);
  expect(hasText('原图下载中')).toBe(false);
});

it('shares one retry across the card and gallery after a missing original, keeping a working fallback preview', async () => {
  const url = 'https://api.unmind.art/v1/ai/image-results/shared.png';
  const media: ChatGeneratedMedia = { id: 'current', type: 'image', assetId: 'shared', url };
  const transfer = startTransfer(media.assetId!, url);
  let finish!: (path: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  ipc.mockImplementation(async cmd => cmd === 'cache_web_image' ? pending : null);
  await act(async () => root.render(<>
    <ChatGeneratedImageCard media={media} onRegenerate={show} />
    <ChatImageGallery images={[media]} selectedId={media.id} onSelect={vi.fn()} onClose={vi.fn()} onEdit={show} />
  </>));
  await imageFailed(url);
  expect(images()).toEqual([url]);
  await act(async () => transfer.finish(''));
  expect(images()).toEqual([url + '?delivery=direct', url]);
  await click('重新下载原图');
  expect(hasText('重新下载原图')).toBe(false);
  expect(images()).toEqual([url + '?delivery=direct', url]);
  await act(async () => finish('D:/shared.png'));
  expect(images()).toEqual(['asset:D:/shared.png', 'asset:D:/shared.png']);
  expect(ipc.mock.calls.filter(([cmd]) => cmd === 'cache_web_image')).toHaveLength(1);
  expect(show).not.toHaveBeenCalled();
});

it('uses a late drawer cache for the matching chat image and its reopened preview only', async () => {
  const url = 'https://cdn.example/large.png';
  const media: ChatGeneratedMedia = { id: 'image', type: 'image', assetId: 'asset', url };
  const asset = { id: 'asset', type: 'image' as const, content: 'large', createdAt: 1,
    url: 'asset:cached.png', path: 'cached.png', sourceUrl: url, thumbnail: 'asset:thumb.png' };
  ipc.mockResolvedValueOnce(null);
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onPreview={show} />));
  expect(images()).toEqual([url]);
  await act(async () => notifyCachedChatImage(asset));
  expect(images()).toEqual(['asset:thumb.png']);
  await click('放大预览图片');
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ path: asset.path }));
  ipc.mockResolvedValue(asset);
  const replaced = 'https://cdn.example/new.png';
  await act(async () => root.render(<ChatGeneratedImageCard media={{ ...media, url: replaced }} />));
  expect(images()).toEqual([replaced]);
  await act(async () => root.render(<ChatImageGallery images={[media]} selectedId={media.id}
    onSelect={vi.fn()} onClose={vi.fn()} onEdit={vi.fn()} />));
  expect(images()).toContain('asset:cached.png');
});

it('prefers the local drawer original over an expired remote thumbnail even without provenance', async () => {
  const path = 'D:/素材库/大图.png';
  const media: ChatGeneratedMedia = { id: 'result', assetId: 'saved', type: 'image',
    url: 'https://example.test/expired.png', thumbnail: 'https://example.test/broken.jpg' };
  ipc.mockResolvedValue({ id: 'saved', type: 'image', path, content: '生成结果', url: 'https://asset.localhost/cache' });
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onPreview={show} />));
  expect(images()).toEqual(['asset:' + path]);
  await click('放大预览图片');
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ path }));
  expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['get_asset_by_id']);
});

it('recovers a broken thumbnail and a moved original in both the gallery and its thumbnail strip', async () => {
  const url = 'https://api.unmind.art/v1/ai/image-results/abc.png';
  const media: ChatGeneratedMedia = { id: 'current', assetId: 'saved', type: 'image', url, path: 'old.png', thumbnail: 'old.jpg' };
  const asset = { id: 'saved', type: 'image', sourceUrl: 'https://cdn.example/generated-images/abc.png?signature=old', path: 'new.png' };
  ipc.mockResolvedValue(asset);
  await act(async () => root.render(<ChatImageGallery images={[media, { id: 'other', type: 'image', path: 'other.png' }]}
    selectedId={media.id} onSelect={vi.fn()} onClose={vi.fn()} onEdit={show} />));
  expect(images()).toEqual(['asset:old.jpg', 'asset:other.png', 'asset:old.png']);
  await imageFailed('asset:old.jpg');
  await imageFailed('asset:old.png');
  await imageFailed('asset:old.png');
  expect(images()).toEqual(['asset:new.png', 'asset:other.png', 'asset:new.png']);
  await click('继续编辑');
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ path: 'new.png' }));
});

it('checks the drawer once more after a remote error without creating a second asset', async () => {
  const media: ChatGeneratedMedia = { id: 'now', type: 'image', assetId: 'saved', url: 'https://example.test/image.png' };
  ipc.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'saved', type: 'image', path: 'late.png', sourceUrl: media.url });
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onRegenerate={show} />));
  await imageFailed(media.url!);
  expect(images()).toEqual(['asset:late.png']);
  expect(show).not.toHaveBeenCalled();
  expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['get_asset_by_id', 'get_asset_by_id']);
});

it('tries only the matching result key and direct bytes, then accepts late local recovery without replay', async () => {
  const url = 'https://cdn.example/generated-images/result.png?signature=expired';
  const stable = 'https://api.unmind.art/v1/ai/image-results/result.png';
  const media: ChatGeneratedMedia = { id: 'now', type: 'image', assetId: 'saved', url };
  ipc.mockResolvedValue({ id: 'saved', type: 'image', sourceUrl: 'https://other.example/different.png', path: 'unrelated.png' });
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onRegenerate={show} />));
  await imageFailed(url);
  expect(images()).toEqual([stable]);
  await imageFailed(stable);
  expect(images()).toEqual([stable + '?delivery=direct']);
  await imageFailed(stable + '?delivery=direct');
  expect(images()).toEqual([]);
  expect(host.all().some(node => node.textContent === '图片暂时无法加载')).toBe(true);
  await act(async () => notifyCachedChatImage({ id: 'saved', type: 'image', sourceUrl: stable, path: 'cached.png', content: '', createdAt: 1 }));
  expect(images()).toEqual(['asset:cached.png']);
  expect(show).not.toHaveBeenCalled();
  expect(ipc.mock.calls.every(([cmd]) => cmd === 'get_asset_by_id')).toBe(true);
});

it('distinguishes a remote library entry from a local save and reloads only the original on request', async () => {
  const media: ChatGeneratedMedia = { id: 'reload', type: 'image', assetId: 'saved', url: 'https://example.test/image.png' };
  const regenerate = vi.fn();
  ipc.mockResolvedValue(null);
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onRegenerate={regenerate} onPreview={show} />));
  expect(hasText('已加入素材库')).toBe(true);
  expect(hasText('已保存到素材库')).toBe(false);
  await imageFailed(media.url!);
  expect(hasText('已保存到素材库')).toBe(false);
  expect(hasText('重新加载原图')).toBe(true);
  ipc.mockResolvedValue({ id: 'saved', type: 'image', sourceUrl: media.url, path: 'D:/saved.png' });
  await click('重新加载原图');
  expect(images()).toEqual(['asset:D:/saved.png']);
  expect(hasText('已保存到素材库')).toBe(true);
  expect(hasText('重新加载原图')).toBe(false);
  expect(regenerate).not.toHaveBeenCalled();
  expect(ipc.mock.calls.every(([cmd]) => cmd === 'get_asset_by_id')).toBe(true);
  await click('放大预览图片');
  expect(show).toHaveBeenCalledWith({ ...media, path: 'D:/saved.png' });
});

it('keeps the original media for explicit actions after exhausting all display sources', async () => {
  const media: ChatGeneratedMedia = { id: 'original', type: 'image', assetId: 'asset', prompt: 'original prompt',
    url: 'https://example.test/image.png', path: 'D:/missing.png' };
  const regenerate = vi.fn();
  ipc.mockResolvedValue(null);
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onRegenerate={regenerate} onAddToCanvas={show} />));
  await imageFailed('asset:' + media.path);
  await imageFailed(media.url!);
  expect(hasText('已保存到素材库')).toBe(false);
  expect(regenerate).not.toHaveBeenCalled();
  await click('发送到画布');
  expect(show).toHaveBeenCalledWith(media);
  await click('重新生成');
  expect(regenerate).toHaveBeenCalledExactlyOnceWith(media);
});

it.each([true, false])('downloads the original via native storage, reusing an active transfer when present (%s)', async pending => {
  const url = 'https://api.unmind.art/v1/ai/image-results/' + 'b'.repeat(64) + '.png';
  const media: ChatGeneratedMedia = { id: 'download', type: 'image', assetId: 'drawer', url };
  const path = 'D:/cache/full.png';
  const fetchLocal = vi.fn(async () => { throw new Error('webview access blocked'); });
  vi.stubGlobal('fetch', fetchLocal);
  ipc.mockImplementation(async cmd => cmd === 'cache_web_image' ? path
    : cmd === 'generated_image_file_mime' ? 'image/png' : null);
  await act(async () => root.render(<ChatImageGallery images={[media]} selectedId={media.id}
    onSelect={vi.fn()} onClose={vi.fn()} onEdit={show} />));
  vi.mocked(saveResultAs).mockResolvedValueOnce('E:/saved/full.png');
  const restored: string[] = [];
  const unsubscribe = subscribeToChatImageRestores((id, matches, fields) => {
    const item = { id, type: 'image' as const, sourceUrl: url, content: '', createdAt: 1 };
    expect(matches(item)).toBe(true);
    expect(matches({ ...item, path: 'D:/other.png' })).toBe(false);
    expect(matches({ ...item, sourceUrl: url + '2' })).toBe(false);
    expect(matches({ ...item, id: 'other' })).toBe(false);
    restored.push(fields.path || '');
  });
  try {
    if (pending) trackChatImageCache(media.assetId!, url, Promise.resolve(path));
    await click('下载原图');
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'cache_web_image')).toHaveLength(pending ? 0 : 1);
    expect(fetchLocal).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(ipc).toHaveBeenCalledWith('save_item_source_as', {
      source: path, dest: 'E:/saved/full.png', itemType: 'image',
    });
    expect(restored).toEqual(pending ? [] : [path]);
  } finally { unsubscribe(); }
});

it('still saves the original after the local file and both remote preview modes fail', async () => {
  const stable = 'https://api.unmind.art/v1/ai/image-results/' + 'c'.repeat(64) + '.jpg';
  const media: ChatGeneratedMedia = {
    id: 'lost', type: 'image', name: '我的封面.jpg', path: 'D:/lost.jpg', thumbnail: 'asset:thumb.png', url: stable,
  };
  ipc.mockImplementation(async (command, args) => command === 'generated_image_file_mime'
    ? (args as { path: string }).path === media.path ? null : 'image/jpeg'
    : command === 'cache_web_image' ? 'D:/cache/restored.jpg' : null);
  await act(async () => root.render(<ChatImageGallery images={[media]} selectedId={media.id}
    onSelect={vi.fn()} onClose={vi.fn()} onEdit={show} />));
  await imageFailed('asset:' + media.path);
  await imageFailed(stable);
  await imageFailed(stable + '?delivery=direct');
  vi.mocked(saveResultAs).mockResolvedValueOnce('E:/saved/我的封面.jpg');
  await click('下载原图');
  expect(ipc).toHaveBeenCalledWith('cache_web_image', expect.objectContaining({ url: stable, generatedResult: true }));
  expect(ipc).toHaveBeenCalledWith('save_item_source_as', expect.objectContaining({
    source: 'D:/cache/restored.jpg', dest: 'E:/saved/我的封面.jpg',
  }));
  expect(saveResultAs).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '我的封面.jpg' }));
});

it('retries the original gallery URL without generation or a second save', async () => {
  const media: ChatGeneratedMedia = { id: 'remote', type: 'image', url: 'https://example.test/remote.png' };
  await act(async () => root.render(<ChatImageGallery images={[media]} selectedId={media.id}
    onSelect={vi.fn()} onClose={vi.fn()} onEdit={show} />));
  await imageFailed(media.url!);
  await click('重新加载原图');
  expect(images()).toEqual([media.url]);
  expect(ipc).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
});

it('groups images from separate and nested calls in a single switchable card, keeping video separate', async () => {
  ipc.mockResolvedValue(null);
  const image = (id: string) => ({ id, type: 'image', assetId: id, url: 'https://example.test/' + id + '.png' });
  const first = { ...photo('first'), toolName: 'generate_image', resultJson: JSON.stringify({ media: [image('a')] }) };
  const more = { ...photo('batch'), toolName: 'generate_image_variants', resultJson: JSON.stringify({
    results: [{ media: [image('b')] }, { outputs: [image('c')] }],
  }) };
  const video = { ...photo('clip'), toolName: 'generate_video',
    resultJson: JSON.stringify({ media: [{ id: 'v', type: 'video', url: 'https://example.test/v.mp4' }] }) };
  const edit = vi.fn(), canvas = vi.fn(), regenerate = vi.fn();
  const display = (id: string) => act(async () => root.render(<ChatMessage message={{ id, role: 'assistant',
    createdAt: 1, status: 'completed', conversationId: 'chat', content: '已生成', attachments: [],
    toolCalls: [first, video, more].map(call => ({ ...call, messageId: id })) }}
    onAddToCanvas={canvas} onEditMedia={edit} onRegenerateMedia={regenerate} onPreviewMedia={show} />));
  await display('reply');
  expect(host.all().filter(el => el.tagName === 'FIGURE')).toHaveLength(2);
  expect(host.all().filter(el => el.tagName === 'VIDEO')).toHaveLength(1);
  expect(images()[0]).toBe(image('a').url);
  expect(images()).toHaveLength(4);
  await click('查看第 3 张，共 3 张');
  expect(images()[0]).toBe(image('c').url);
  await click('发送到画布');
  await click('继续编辑');
  await click('重新生成');
  await click('放大预览图片');
  expect(edit).toHaveBeenCalledWith(expect.objectContaining(image('c')));
  expect(canvas).toHaveBeenCalledWith(expect.objectContaining(image('c')));
  expect(regenerate).toHaveBeenCalledWith(expect.objectContaining(image('c')), 'reply');
  expect(show).toHaveBeenCalledWith(expect.objectContaining(image('c')),
    ['a', 'b', 'c'].map(id => expect.objectContaining(image(id))));
  await display('other');
  expect(images()[0]).toBe(image('a').url);
});

it('can switch away from an unavailable image and back without triggering regeneration', async () => {
  const media = ['lost', 'ok'].map(id => ({ id, type: 'image', url: 'https://example.test/' + id + '.png' }));
  await render([{ ...photo('two'), toolName: 'generate_image', resultJson: JSON.stringify({ media }) }], { status: 'completed' });
  await imageFailed(media[0].url);
  expect(hasText('重新加载原图')).toBe(true);
  await click('查看第 2 张，共 2 张');
  expect(images()[0]).toBe(media[1].url);
  expect(hasText('重新加载原图')).toBe(false);
  await click('查看第 1 张，共 2 张');
  expect(hasText('重新加载原图')).toBe(true);
  expect(ipc).not.toHaveBeenCalled();
});

it('keeps generated video playback and actions independent of image recovery', async () => {
  const media: ChatGeneratedMedia = { id: 'video', type: 'video', assetId: 'saved', url: 'https://example.test/clip.mp4' };
  await act(async () => root.render(<ChatGeneratedImageCard media={media} onAddToCanvas={show} />));
  expect(host.all().find(node => node.tagName === 'VIDEO')?.src).toBe(media.url);
  expect(hasText('已保存到素材库')).toBe(true);
  expect(hasText('重新加载原图')).toBe(false);
  await click('发送到画布');
  expect(show).toHaveBeenCalledWith(media);
  expect(ipc).not.toHaveBeenCalled();
});

it('collapses beyond four file cards per reply and keeps a late player mounted when more files arrive', async () => {
  const batch = (id: string, names: string[]): ChatToolCall => ({ ...photo(id),
    resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'present',
      files: names.map(name => ({ name, path: 'D:/delivery/' + name, mediaType: name.endsWith('.mp4') ? 'video/mp4' : undefined })) }) });
  const names = ['room.blend', 'light.fbx', 'camera.fbx', 'room.c4d'];
  const first = batch('first', names);
  const next = batch('second', ['textures.zip', 'final.mp4']);
  const last = batch('last', ['readme.txt']);
  const files = () => host.all().flatMap(node => node.attributes['aria-label']?.startsWith('生成文件：')
    ? [node.attributes['aria-label'].slice('生成文件：'.length)] : []);
  const toggle = () => host.all().find(node => node.attributes.class === 'chat-delivered-files__toggle');
  const player = () => host.all().find(node => node.tagName === 'VIDEO');
  await render([first]);
  expect(files()).toEqual(names);
  expect(toggle()).toBeUndefined();
  await render([first, next]);
  expect(files()).toEqual([...names.slice(0, 3), 'final.mp4']);
  expect(toggle()?.attributes['aria-expanded']).toBe('false');
  const video = player();
  expect(video).toBeDefined();
  await click('展开全部 6 个文件');
  expect(files()).toEqual([...names, 'textures.zip', 'final.mp4']);
  expect(player()).toBe(video);
  await render([first, next, last], { status: 'completed' });
  expect(toggle()?.attributes['aria-expanded']).toBe('true');
  expect(files()).toEqual([...names, 'textures.zip', 'final.mp4', 'readme.txt']);
  for (const title of ['定位文件 · D:/delivery/room.c4d', '另存为 · textures.zip']) {
    expect(host.all().some(node => node.attributes.title === title)).toBe(true);
  }
  await click('收起文件列表');
  expect(player()).toBe(video);
  expect(files()).toHaveLength(4);
  await click('展开全部 7 个文件');
  await render([first, next], { conversationId: 'another' });
  expect(files()).toHaveLength(4);
  expect(toggle()?.attributes['aria-expanded']).toBe('false');
});

it('bounds native image reads, releases distant pixels, drops late results and rechecks receipts on return', async () => {
  const move = previewViewport();
  const png = 'data:image/png;base64,AQ==';
  let late!: (value: string) => void;
  ipc.mockReturnValueOnce(new Promise(done => { late = done; })).mockResolvedValue(png);
  await render(['a', 'b', 'c', 'd'].map(photo));
  expect(ipc).not.toHaveBeenCalled();
  await move(true, 0, 1);
  expect(images()).toEqual([png]);
  await move(false, 0, 1);
  await act(async () => { vi.advanceTimersByTime(500); });
  await move(true, 1);
  expect(ipc).toHaveBeenCalledTimes(2);
  await move(false, 1);
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(images()).toEqual([]);
  expect(host.all().find(node => node.attributes.title === 'b.jpg' && node.tagName === 'SPAN')?.style).toMatchObject({ width: '132px', height: '90px' });
  await act(async () => late(png));
  expect(images()).toEqual([]);
  await move(true, 1);
  expect(ipc).toHaveBeenCalledTimes(3);
  expect(images()).toEqual([png]);
  await click('放大查看 · b.jpg');
  expect(show.mock.calls[0][1]?.map(item => item.name)).toEqual(['b.jpg']);
});

it('cancels queued reads when a chat closes and holds slots until the running native decoders return', async () => {
  const move = previewViewport();
  const complete: (() => void)[] = [];
  ipc.mockImplementation(() => new Promise(done => complete.push(() => done('data:image/png;base64,AQ=='))));
  await render(['a', 'b', 'c', 'd'].map(photo));
  await move(true, 0, 1, 2, 3);
  expect(ipc).toHaveBeenCalledTimes(2);
  await render([], { conversationId: 'another' });
  await act(async () => complete.forEach(resolve => resolve()));
  expect(ipc).toHaveBeenCalledTimes(2);
  expect(images()).toEqual([]);
});

it('defers native SVG rasterization until the corresponding card is near the viewport', async () => {
  const move = previewViewport();
  ipc.mockResolvedValue('data:image/png;base64,AQ==');
  await act(async () => root.render(<ChatGeneratedFileCard conversationId="chat" file={{ id: 'svg', name: 'logo.svg', format: 'svg',
    path: 'D:/logo.svg', svgReceipt: { callId: 'a', messageId: 'reply' } }} />));
  expect(ipc).not.toHaveBeenCalled();
  await move(true, 0);
  expect(images()).toHaveLength(1);
  await move(false, 0);
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(images()).toEqual([]);
});

it('revokes the check thumbnail after it leaves view and retains an open dialog', async () => {
  const move = previewViewport();
  vi.spyOn(storedPreviews, 'loadMediaReadPreviews').mockResolvedValue([{ index: 0, blob: new Blob(['png'], { type: 'image/png' }) }]);
  vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:one').mockReturnValueOnce('blob:two');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  await act(async () => root.render(<ChatImageCheckGroup conversationId="chat"
    items={[{ call: photo('a'), pages: [{ index: 0, label: 'photo' }] }]} />));
  await move(true, 0);
  await move(false, 0);
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(revoke).toHaveBeenCalledWith('blob:one');
  expect(images()).toEqual([]);
  await move(true, 0);
  await click('放大 photo');
  await move(false, 0);
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(images()).toEqual(['blob:two', 'blob:two']);
  expect(revoke).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  expect(revoke).toHaveBeenCalledWith('blob:two');
});

it('adds later receipts without refetching earlier images and saves the original instead of the PNG thumbnail', async () => {
  const png = 'data:image/png;base64,AQ==';
  ipc.mockResolvedValueOnce(png).mockResolvedValueOnce(png);
  await render([photo('a')]);
  await render([photo('a'), photo('b')]);
  expect(ipc).toHaveBeenCalledTimes(2);
  expect(ipc).toHaveBeenNthCalledWith(2, 'chat_preview_reply_image',
    { conversationId: 'chat', messageId: 'reply', callId: 'b', path: 'D:/delivery/b.jpg' });
  expect(images()).toEqual([png, png]);
  await click('放大查看 · b.jpg');
  const [item, items] = show.mock.calls[0];
  expect(items?.map(entry => entry.name)).toEqual(['a.jpg', 'b.jpg']);
  expect(item.url).toBe(png);
  expect(item.path).toBeUndefined();
  const edit = vi.fn();
  await act(async () => root.render(<ChatImageGallery images={items!} selectedId={item.id}
    onClose={vi.fn()} onEdit={edit} onSelect={vi.fn()} />));
  vi.mocked(saveResultAs).mockResolvedValueOnce('E:/saved/b.jpg');
  await click('下载原图');
  expect(ipc).toHaveBeenLastCalledWith('chat_copy_generated_file',
    { conversationId: 'chat', sourcePath: 'D:/delivery/b.jpg', destinationPath: 'E:/saved/b.jpg' });
  await click('继续编辑');
  expect(edit).toHaveBeenCalledWith(expect.objectContaining({ path: 'D:/delivery/b.jpg' }));
});

it('keeps live renders visible while fetching another batch and deduplicates the published image by digest', async () => {
  const foreground = (id: string): ChatToolCall => ({ ...photo(id), toolName: 'run_command',
    argumentsJson: JSON.stringify({ command: 'blender -b' }),
    resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'run_command', kind: 'foreground', exitCode: 0,
      stdout: { text: "Saved: 'C:/work/" + id + ".jpg'" } }) });
  const view = (id: string) => ({ id: id + ':blender:0', type: 'image', name: id + '.jpg', sha256: id.repeat(64),
    path: 'D:/cache/' + id + '.jpg', renderCallId: id });
  let complete!: (value: unknown) => void;
  ipc.mockResolvedValueOnce([view('a')]).mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
  await render([foreground('a')]);
  const commands = [foreground('a'), foreground('b')];
  await render(commands);
  expect(images()).toEqual(['asset:D:/cache/a.jpg']);
  await act(async () => complete([view('b'), view('a')]));
  expect(images()).toEqual(['asset:D:/cache/b.jpg', 'asset:D:/cache/a.jpg']);
  const png = 'data:image/png;base64,Ag==';
  ipc.mockResolvedValueOnce(png);
  await render([...commands, { ...photo('b'), id: 'delivery' }], { status: 'completed' });
  expect(images()).toEqual([png]);
});

it('discards late thumbnails from another conversation and never uses a path returned in place of image data', async () => {
  let resolve!: (value: string) => void;
  ipc.mockReturnValueOnce(new Promise(done => { resolve = done; })).mockResolvedValueOnce('D:/unverified/photo.png');
  await render([photo('a')]);
  await render([photo('a')], { conversationId: 'other' });
  await act(async () => resolve('data:image/png;base64,AQ=='));
  expect(images()).toEqual([]);
  expect(host.all().some(el => el.attributes.title === '定位文件 · D:/delivery/a.jpg')).toBe(true);
});
