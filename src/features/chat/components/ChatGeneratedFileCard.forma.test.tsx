import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { Children, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import { ChatHistoryPopover } from './ChatHistoryOverlays';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => `asset:${path}` }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));

// Exercise the card's event handlers in the Node runner. Only the popover anchor needs a DOM ref.
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[] }));
vi.mock('react', async load => ({
  ...await load<typeof import('react')>(),
  useState(initial: unknown) {
    const i = hooks.cursor++;
    if (!(i in hooks.slots)) hooks.slots[i] = initial;
    return [hooks.slots[i], (next: unknown) => { hooks.slots[i] = next; }];
  },
  useRef(initial: unknown) { return hooks.slots[hooks.cursor++] ??= { current: initial }; },
  useId: () => 'notes', useEffect: () => {}, useMemo: (get: () => unknown) => get(),
  useCallback: (fn: unknown) => fn,
}));

type ElementProps = { children?: ReactNode; 'aria-label'?: string; role?: string };
function descendants(node: ReactNode): ReactElement<ElementProps>[] {
  return Children.toArray(node).flatMap(child =>
    isValidElement<ElementProps>(child) ? [child, ...descendants(child.props.children)] : []);
}

const file = { id: 'a', modelId: 'plate', revision: '3', name: 'plate.glb', format: 'glb', path: 'C:/fixture/plate.glb' };
function card(props: ComponentProps<typeof ChatGeneratedFileCard>) {
  const render = () => {
    hooks.cursor = 0;
    return descendants(ChatGeneratedFileCard(props));
  };
  const more = () => render().find(node => node.props['aria-label'] === '更多文件操作')!
    .props as { ref: { current: unknown }; onClick: () => void; disabled: boolean };
  const popover = () => render().find(node => node.type === ChatHistoryPopover)?.props as ComponentProps<typeof ChatHistoryPopover>;
  const openSave = () => {
    const button = more();
    expect(button.disabled).toBe(false);
    button.ref.current = { focus: vi.fn() };
    button.onClick();
    return popover().items.find(item => item.label === '另存为…')!;
  };
  return { render, openSave, popover, more, feedback: (role: string) => render().find(node => node.props.role === role)?.props.children };
}

beforeEach(() => { hooks.slots = []; vi.resetAllMocks(); });

it('locates and copies the delivered snapshot directly, not its source or display name', async () => {
  const bundle = { id: 'bundle', name: '概念模型.zip', format: 'zip', path: 'D:/results/7-bundle.zip', sourcePath: 'D:/work/bundle.zip' };
  const ui = card({ file: bundle, conversationId: 'owner' });
  const click = (label: string) => {
    const control = ui.render().find(node => node.type === 'button' && (node.props as { title?: string }).title === label + ' · ' + bundle.path);
    (control!.props as { onClick: () => void }).onClick();
  };
  vi.mocked(invoke).mockResolvedValueOnce(undefined);
  click('定位文件');
  await vi.waitFor(() => expect(ui.more().disabled).toBe(false));
  expect(invoke).toHaveBeenCalledExactlyOnceWith('show_in_folder', { path: bundle.path });
  vi.mocked(writeText).mockResolvedValueOnce(undefined);
  click('复制路径');
  await vi.waitFor(() => expect(ui.more().disabled).toBe(false));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(bundle.path);
  expect(ui.popover()).toBeUndefined();
  vi.mocked(writeText).mockRejectedValueOnce(new Error('clipboard busy'));
  click('复制路径');
  await vi.waitFor(() => expect(ui.feedback('alert')).toContain('clipboard busy'));
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('opens the format submenu before the native dialog and reports its result on the owning Forma card', async () => {
  const ui = card({ file, conversationId: 'owner' });
  const chooseStep = () => {
    const item = ui.openSave();
    expect(item.submenu).toBe(true);
    item.action();
    const formats = ui.popover().submenu!.items;
    expect(formats).toHaveLength(9);
    formats.find(option => option.label.startsWith('STEP'))!.action();
  };
  vi.mocked(save).mockResolvedValueOnce('D:/part.StP').mockResolvedValueOnce(null).mockResolvedValueOnce('D:/part.glb');
  vi.mocked(invoke).mockResolvedValueOnce('D:/saved.StP');
  chooseStep();
  expect(ui.more().disabled).toBe(true);
  await vi.waitFor(() => expect(ui.feedback('status')).toContain('已保存至 D:/saved.StP'));
  expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_export_forma_model',
    { conversationId: 'owner', modelId: 'plate', revision: 3, destinationPath: 'D:/part.StP' });
  chooseStep();
  await vi.waitFor(() => expect(ui.more().disabled).toBe(false));
  expect(ui.feedback('status')).toBeUndefined();
  expect(ui.feedback('alert')).toBeUndefined();
  chooseStep();
  await vi.waitFor(() => expect(ui.feedback('alert')).toContain('.step 或 .stp'));
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('requires the owning conversation before opening a file picker', async () => {
  const ui = card({ file });
  ui.openSave().action();
  await vi.waitFor(() => expect(ui.feedback('alert')).toContain('缺少文件所属会话'));
  expect(save).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it.each([{ file: { ...file, modelId: undefined }, conversationId: 'owner' }])(
  'continues to copy the GLB directly when export identity is incomplete', async props => {
    const item = card(props).openSave();
    expect(item.submenu).toBeUndefined();
    vi.mocked(save).mockResolvedValueOnce('D:/copy.glb');
    item.action();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_copy_generated_file',
      { conversationId: 'owner', sourcePath: file.path, destinationPath: 'D:/copy.glb' }));
  });

it('retains Save As after a local audio codec fails and does not launch a file on playback error', async () => {
  const audio = {id:'audio',name:'record.wav',format:'wav',mimeType:'audio/wav',path:'E:/delivered/record.wav'};
  const ui = card({file:audio,conversationId:'owner'});
  const player = ui.render().find(node=>node.type==='audio')!.props as {onError:()=>void;autoPlay?:boolean};
  expect(player.autoPlay).not.toBe(true);
  player.onError();
  expect(ui.render().some(node=>node.type==='audio')).toBe(false);
  expect(ui.feedback('status')).toContain('可另存后用播放器打开');
  expect(invoke).not.toHaveBeenCalled();
  vi.mocked(save).mockResolvedValueOnce('D:/copy.wav');
  ui.openSave().action();
  await vi.waitFor(()=>expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_copy_generated_file',{
    conversationId:'owner',sourcePath:audio.path,destinationPath:'D:/copy.wav',
  }));
});

it('keeps open and reveal actions when a native Rhino recording fails to play', async () => {
  const video = { id: 'clip', name: 'Rhino-steps-1.mp4', format: 'mp4', mimeType: 'video/mp4', path: 'E:/media/Rhino-steps-1.mp4' };
  const ui = card({ file: video, rhinoRecording: true });
  const player = ui.render().find(node => node.type === 'video')!.props as { onError: () => void; controls?: boolean };
  expect(player.controls).toBe(true);
  player.onError();
  expect(ui.render().some(node => node.type === 'video')).toBe(false);
  expect(ui.feedback('status')).toContain('系统播放器');
  expect(ui.feedback('status')).not.toContain('另存');
  expect(invoke).not.toHaveBeenCalled();
  const button = (title: string) => ui.render().find(node => node.type === 'button' &&
    (node.props as { title?: string }).title === title)!.props as { onClick: () => void; disabled: boolean };
  vi.mocked(invoke).mockResolvedValue(undefined);
  button('打开文件').onClick();
  await vi.waitFor(() => expect(button('打开文件').disabled).toBe(false));
  button('定位文件 · ' + video.path).onClick();
  expect(invoke).toHaveBeenNthCalledWith(1, 'open_file', { path: video.path });
  expect(invoke).toHaveBeenNthCalledWith(2, 'show_in_folder', { path: video.path });
  expect(save).not.toHaveBeenCalled();
});

it.each(['Dockerfile','.gitkeep'])('saves %s without forcing an artificial suffix', async name => {
  const ui = card({file:{id:'plain',name,format:'',path:`E:/delivery/${name}`},conversationId:'owner'});
  vi.mocked(save).mockResolvedValueOnce(null);
  ui.openSave().action();
  await vi.waitFor(()=>expect(save).toHaveBeenCalledExactlyOnceWith({defaultPath:name}));
  expect(invoke).not.toHaveBeenCalled();
});
