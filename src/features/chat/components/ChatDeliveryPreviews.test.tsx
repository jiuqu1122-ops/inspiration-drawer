import { invoke } from '@tauri-apps/api/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveResultAs } from '../../settings/saveResultAs';
import type { ChatGeneratedMedia, ChatMessage as Message, ChatToolCall } from '../model/chatTypes';
import { ChatImageGallery } from './ChatImageGallery';
import { ChatGeneratedImageCard } from './ChatGeneratedImageCard';
import { notifyCachedChatImage } from '../../generatedImageCache';
import { ChatMessage } from './ChatMessage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => 'asset:' + path }));
vi.mock('../../settings/saveResultAs', () => ({ saveResultAs: vi.fn() }));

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
