import { invoke } from '@tauri-apps/api/core';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatGlbPreview } from './ChatGlbPreview';
import { openChatGlb } from './chatGlbViewer';
import { ChatRhinoModelPreview } from './ChatRhinoModelPreview';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => 'asset:' + path }));
vi.mock('lucide-react', () => ({ Box: () => null, Camera: () => null, Grid2x2: () => null, Layers: () => null, X: () => null, RotateCcw: () => null }));
vi.mock('./chatGlbViewer', () => ({ openChatGlb: vi.fn() }));

// Mount real React effects in the Node test runner, with only the host nodes
// and events used by this card. IPC promises can resolve in either order.
class NodeFixture extends EventTarget {
  nodeType = 1;
  ownerDocument = document;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode?: NodeFixture;
  tagName: string;
  nodeName: string;
  children: NodeFixture[] = [];
  attributes: Record<string, string> = {};
  src = '';
  textContent = '';
  constructor(name: string) {
    super();
    this.tagName = this.nodeName = name.toUpperCase();
  }
  setAttribute(name: string, value: string) { this.attributes[name] = String(value); }
  removeAttribute(name: string) { delete this.attributes[name]; }
  appendChild(item: NodeFixture) { item.parentNode = this; this.children.push(item); }
  insertBefore(item: NodeFixture, next: NodeFixture) { item.parentNode = this; this.children.splice(this.children.indexOf(next), 0, item); }
  removeChild(item: NodeFixture) { this.children.splice(this.children.indexOf(item), 1); }
  all(): NodeFixture[] { return [this, ...this.children.flatMap(child => child.all())]; }
}

const conversationId = 'owner', path = 'D:/archive/Body.3dm';
const poster = 'D:/archive/sheet.png', rendered = 'D:/cache/render.png';
const product = 'D:/cache/product.png', exploded = 'D:/cache/exploded.png';
const onPreview = vi.fn(), command = 'chat_rhino_model_preview';
const ipc = vi.mocked(invoke);
let host: NodeFixture, root: Root;
beforeEach(() => {
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null,
    createElement: (tag: string) => new NodeFixture(tag),
    createTextNode: (text: string) => Object.assign(new NodeFixture('#text'), {nodeType: 3, textContent: text}),
  });
  Object.assign(win, { document: doc });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = new NodeFixture('div');
  root = createRoot(host as unknown as HTMLElement);
  ipc.mockReset();
  vi.mocked(openChatGlb).mockReset();
  onPreview.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const mount = (previewPath?: string, owner = conversationId, studioView?: 'product' | 'exploded') => act(async () => root.render(<StrictMode>
  <ChatRhinoModelPreview path={path} conversationId={owner} previewPath={previewPath} studioView={studioView} onPreview={onPreview} />
</StrictMode>));
const find = (tag: string) => host.all().find(node => node.tagName === tag);
const status = () => host.all().find(node => node.attributes.role === 'status')?.textContent;
const click = (label: string) => act(async () => {
  const target = host.all().find(node => node.tagName === 'BUTTON' &&
    [node.attributes.title, node.attributes['aria-label'], node.textContent, ...node.children.map(item => item.textContent)].includes(label));
  expect(target, label).toBeDefined();
  host.dispatchEvent(Object.defineProperty(new Event('click'), 'target', {value: target}));
});
const broken = () => act(async () => { find('IMG')!.dispatchEvent(new Event('error')); });
const defer = () => {
  let resolve!: (file: string) => void;
  ipc.mockReturnValueOnce(new Promise<string>(done => { resolve = done; }));
  return (file: string) => act(async () => resolve(file));
};

describe('Rhino model card', () => {
  it('keeps a zoomable sheet during rendering and opens the displayed view after switching', async () => {
    const done = defer();
    await mount(poster);
    expect(ipc).toHaveBeenCalledExactlyOnceWith(command, {conversationId, path, view: 'render'});
    expect(status()).toContain('正在渲染');
    expect(find('IMG')?.src).toBe('asset:' + poster);
    await click('放大预览 Body.3dm');
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({path: poster}), [expect.objectContaining({path: poster})]);
    await done(rendered);
    expect(status()).toBeUndefined();
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    await click('放大预览 Body.3dm');
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({path: rendered}), [expect.objectContaining({path: rendered})]);
    await click('四视图');
    expect(find('IMG')?.src).toBe('asset:' + poster);
    await click('渲染预览');
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    expect(ipc).toHaveBeenCalledTimes(1);
  });
  it('respects explicit selection even if a previous render completes late', async () => {
    const done = defer();
    await mount(poster);
    await click('四视图');
    await done(rendered);
    expect(find('IMG')?.src).toBe('asset:' + poster);
    expect(status()).toBeUndefined();
    await click('渲染预览');
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    expect(ipc).toHaveBeenCalledTimes(1);
  });
  it('can regenerate a broken archive sheet and retry a failed render without overwriting either view', async () => {
    ipc.mockRejectedValueOnce('render unavailable').mockResolvedValueOnce('D:/cache/sheet.png').mockResolvedValueOnce(rendered);
    await mount(poster);
    expect(status()).toContain('已显示四视图');
    await broken();
    expect(ipc).toHaveBeenNthCalledWith(2, command, {conversationId, path});
    expect(find('IMG')?.src).toBe('asset:D:/cache/sheet.png');
    await click('重新加载渲染预览');
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    await broken();
    expect(find('IMG')?.src).toBe('asset:D:/cache/sheet.png');
    expect(ipc).toHaveBeenCalledTimes(3);
  });
  it('uses the legacy request for the sheet and keeps the render if the sheet is unavailable', async () => {
    ipc.mockResolvedValueOnce(rendered).mockResolvedValueOnce(null);
    await mount();
    await click('四视图');
    expect(ipc).toHaveBeenLastCalledWith(command, {conversationId, path});
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    expect(status()).toContain('四视图暂不可用');
  });
  it('does not display a late result from a different conversation', async () => {
    const old = defer(), current = defer();
    await mount();
    await mount(poster, 'new-owner');
    await old('D:/old/image.png');
    expect(find('IMG')?.src).toBe('asset:' + poster);
    await current(rendered);
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    expect(ipc).toHaveBeenCalledTimes(2);
  });
  it('drops queued cards from a previous conversation before invoking the native renderer', async () => {
    const old = defer();
    ipc.mockResolvedValueOnce(rendered);
    await act(async () => root.render(<>
      <ChatRhinoModelPreview path={path} conversationId="old" />
      <ChatRhinoModelPreview path="D:/archive/Other.3dm" conversationId="old" studioView="product" />
    </>));
    expect(ipc).toHaveBeenCalledTimes(1);
    await mount(poster);
    expect(find('IMG')?.src).toBe('asset:' + poster);
    await old('D:/old/image.png');
    expect(ipc).toHaveBeenCalledTimes(2);
    expect(ipc).toHaveBeenLastCalledWith(command, {conversationId, path, view: 'render'});
    expect(find('IMG')?.src).toBe('asset:' + rendered);
  });
  it('skips a queued offscreen card until it is visible again', async () => {
    const move: ((visible: boolean) => void)[] = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: {isIntersecting: boolean}[]) => void) {
        move.push(isIntersecting => callback([{ isIntersecting }]));
      }
      observe() {}
      disconnect() {}
    });
    const done = defer();
    ipc.mockResolvedValueOnce(product);
    await act(async () => root.render(<>
      <ChatRhinoModelPreview path={path} conversationId={conversationId} />
      <ChatRhinoModelPreview path="D:/archive/Other.3dm" conversationId={conversationId} studioView="product" />
    </>));
    await act(async () => { move[0](true); move[1](true); move[1](false); });
    await done(rendered);
    expect(ipc).toHaveBeenCalledTimes(1);
    await act(async () => { move[1](true); move[1](true); });
    expect(ipc).toHaveBeenCalledTimes(2);
    expect(ipc).toHaveBeenLastCalledWith(command, {conversationId, path: 'D:/archive/Other.3dm', view: 'product'});
  });
  it('waits until near the viewport and falls back to a newly generated sheet for an unavailable render', async () => {
    let observe!: (entries: {isIntersecting: boolean}[]) => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof observe) { observe = callback; }
      observe() {}
      disconnect() {}
    });
    ipc.mockResolvedValueOnce(null).mockResolvedValueOnce(poster);
    await mount();
    await act(async () => observe([{isIntersecting: false}]));
    expect(ipc).not.toHaveBeenCalled();
    await act(async () => observe([{isIntersecting: true}]));
    expect(ipc).toHaveBeenCalledExactlyOnceWith(command, {conversationId, path, view: 'render'});
    await act(async () => observe([{isIntersecting: true}]));
    expect(ipc).toHaveBeenLastCalledWith(command, {conversationId, path});
    expect(find('IMG')?.src).toBe('asset:' + poster);
    expect(status()).toContain('已显示四视图');
  });
  it('allows retry after two errors without automatically repeating any job', async () => {
    ipc.mockRejectedValueOnce('没有已连接的 Rhino 9 后台插件').mockRejectedValueOnce('sheet failed')
      .mockResolvedValueOnce(rendered);
    await mount();
    expect(ipc).toHaveBeenCalledTimes(2);
    expect(status()).toContain('连接 Rhino 9');
    expect(find('IMG')).toBeUndefined();
    await click('重新加载模型预览');
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    expect(ipc).toHaveBeenCalledTimes(3);
  });
  it('shows the legacy poster without requesting a render outside a conversation', async () => {
    await mount(poster, '', 'product');
    expect(ipc).not.toHaveBeenCalled();
    expect(status()).toBeUndefined();
    expect(find('IMG')?.src).toBe('asset:' + poster);
  });
  it.each(['product', 'exploded'] as const)('automatically loads only the requested %s studio image', async studioView => {
    const done = defer();
    const file = studioView === 'product' ? product : exploded;
    await mount(poster, conversationId, studioView);
    expect(ipc).toHaveBeenCalledExactlyOnceWith(command, {conversationId, path, view: studioView});
    expect(status()).toContain('Blender');
    expect(find('IMG')?.src).toBe('asset:' + poster);
    await done(file);
    expect(status()).toBeUndefined();
    expect(find('IMG')?.src).toBe('asset:' + file);
    await click('放大预览 Body.3dm');
    expect(onPreview).toHaveBeenCalledWith(expect.objectContaining({path: file}), [expect.objectContaining({path: file})]);
  });
  it('keeps old cards local until explicitly requested, and reuses each studio job across switches', async () => {
    ipc.mockResolvedValueOnce(rendered);
    const complete = defer();
    ipc.mockResolvedValueOnce(exploded);
    await mount();
    expect(ipc).toHaveBeenCalledExactlyOnceWith(command, {conversationId, path, view: 'render'});
    await click('效果图');
    expect(ipc).toHaveBeenNthCalledWith(2, command, {conversationId, path, view: 'product'});
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    await click('爆炸图');
    expect(status()).toContain('爆炸图');
    expect(ipc).toHaveBeenCalledTimes(2);
    await complete(product);
    expect(ipc).toHaveBeenNthCalledWith(3, command, {conversationId, path, view: 'exploded'});
    expect(find('IMG')?.src).toBe('asset:' + exploded);
    await click('效果图');
    expect(find('IMG')?.src).toBe('asset:' + product);
    await click('爆炸图');
    expect(find('IMG')?.src).toBe('asset:' + exploded);
    expect(ipc).toHaveBeenCalledTimes(3);
  });
  it('reports missing Blender while showing the local render, then retries only the requested view', async () => {
    ipc.mockRejectedValueOnce('没有找到已安装的 Blender，仍可使用本地模型预览。')
      .mockResolvedValueOnce(rendered).mockResolvedValueOnce(product);
    await mount(poster, conversationId, 'product');
    expect(ipc).toHaveBeenNthCalledWith(2, command, {conversationId, path, view: 'render'});
    expect(status()).toContain('未找到 Blender');
    expect(status()).toContain('已显示渲染预览');
    expect(find('IMG')?.src).toBe('asset:' + rendered);
    await click('重新加载效果图');
    expect(ipc).toHaveBeenNthCalledWith(3, command, {conversationId, path, view: 'product'});
    expect(find('IMG')?.src).toBe('asset:' + product);
    expect(status()).toBeUndefined();
    expect(ipc).toHaveBeenCalledTimes(3);
  });
  it('falls back from a broken exploded image to render and then sheet, without requesting product', async () => {
    ipc.mockResolvedValueOnce(exploded).mockRejectedValueOnce('render unavailable').mockResolvedValueOnce(poster);
    await mount(undefined, conversationId, 'exploded');
    await broken();
    expect(ipc).toHaveBeenNthCalledWith(2, command, {conversationId, path, view: 'render'});
    expect(ipc).toHaveBeenNthCalledWith(3, command, {conversationId, path});
    expect(status()).toContain('爆炸图生成失败');
    expect(status()).toContain('已显示四视图');
    expect(find('IMG')?.src).toBe('asset:' + poster);
    expect(ipc).toHaveBeenCalledTimes(3);
  });
  it('stops after every fallback fails and allows a manual retry even for null results', async () => {
    ipc.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(exploded);
    await mount(undefined, conversationId, 'exploded');
    expect(ipc).toHaveBeenCalledTimes(3);
    expect(find('IMG')).toBeUndefined();
    expect(status()).toContain('爆炸图生成失败');
    expect(status()).not.toContain('已显示');
    await click('重新加载模型预览');
    expect(ipc).toHaveBeenNthCalledWith(4, command, {conversationId, path, view: 'exploded'});
    expect(find('IMG')?.src).toBe('asset:' + exploded);
    expect(ipc).toHaveBeenCalledTimes(4);
  });
});

function interactiveViewport() {
  vi.useFakeTimers();
  Object.assign(window, {setTimeout, clearTimeout});
  let move!: (visible: boolean) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      move = isIntersecting => callback([{ isIntersecting }]);
    }
    observe() {}
    disconnect() {}
  });
  return (visible: boolean) => move(visible);
}

it('releases offscreen interactive 3DM resources, then restores the camera on a fresh canvas', async () => {
  const move = interactiveViewport();
  const camera = { position: [1, 2, 3], target: [0, 0, 0], direction: [0, 0, 1] };
  const scene = { names: ['body', 'cap'], reset: vi.fn(), cameraState: () => camera, showThrough: vi.fn() };
  const open = vi.mocked(openChatGlb).mockResolvedValue(scene);
  const file = { id: 'model', name: 'Body.3dm', format: '3dm', path };
  await act(async () => root.render(<ChatGlbPreview file={file} directPlan={{}} />));
  expect(open).not.toHaveBeenCalled();
  await act(async () => move(true));
  await act(async () => vi.dynamicImportSettled());
  expect(open).toHaveBeenCalledTimes(1);
  const [canvas, , signal] = open.mock.calls[0];
  await act(async () => { move(false); move(true); vi.advanceTimersByTime(1000); });
  expect(signal.aborted).toBe(false);
  await act(async () => { move(false); vi.advanceTimersByTime(1000); });
  expect(signal.aborted).toBe(true);
  expect(find('CANVAS')).toBeUndefined();
  await act(async () => move(true));
  await act(async () => vi.dynamicImportSettled());
  expect(open).toHaveBeenCalledTimes(2);
  expect(open.mock.calls[1][0]).not.toBe(canvas);
  expect(open.mock.calls[1][4]).toEqual(camera);
  await click('正面');
  expect(scene.reset).toHaveBeenCalledWith('front');
  await click('收起预览');
  expect(open.mock.calls[1][2].aborted).toBe(true);
});

it('aborts a pending GLB fetch when the card disappears and ignores its late error on resume', async () => {
  const move = interactiveViewport();
  let fail!: (error: Error) => void;
  const open = vi.mocked(openChatGlb).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }))
    .mockResolvedValueOnce({ names: [], reset: vi.fn(), cameraState: vi.fn(), showThrough: vi.fn() });
  const file = { id: 'model', name: 'Body.glb', format: 'glb', path: 'D:/archive/Body.glb' };
  await act(async () => root.render(<ChatGlbPreview file={file} />));
  expect(open).not.toHaveBeenCalled();
  await click('交互预览 Body.glb');
  await act(async () => vi.dynamicImportSettled());
  await act(async () => { move(false); vi.advanceTimersByTime(1000); });
  expect(open.mock.calls[0][2].aborted).toBe(true);
  await act(async () => move(true));
  await act(async () => vi.dynamicImportSettled());
  await act(async () => fail(new Error('old request')));
  expect(open).toHaveBeenCalledTimes(2);
  expect(status()).toBeUndefined();
  expect(find('CANVAS')).toBe(open.mock.calls[1][0]);
});
