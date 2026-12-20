import { invoke } from '@tauri-apps/api/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DrawerShell } from '../../drawer/components/DrawerShell';
import { resolveWorkbenchSettingsSection } from '../../drawer/components/WorkbenchSettings';
import type { ChatMessage as Message } from '../model/chatTypes';
import { ChatMessage } from './ChatMessage';
import { OpenNetworkSettings } from './ChatNetworkRepair';
import { WorkbenchNetworkSettings } from '../../drawer/components/WorkbenchNetworkSettings';
import { saveErrorLog } from '../../diagnostics/ErrorLogExport';

const lookupFailure = 'MODEL_CONTEXT_UNAVAILABLE: 模型容量查询暂时不可用；未提交模型请求';
const readFailure = 'MODEL_CONTEXT_UNAVAILABLE: 模型容量回执读取中断';
const summary = '网络错误，请修复。';
const reply = (content: string, fields: Partial<Message> = {}): Message => ({
  id: 'failed', conversationId: 'draft', role: 'assistant', status: 'error',
  content, createdAt: 1, attachments: [], toolCalls: [], ...fields,
});
const retry = vi.fn();
const render = (message: Message) => renderToStaticMarkup(
  <OpenNetworkSettings.Provider value={vi.fn()}><ChatMessage message={message} /></OpenNetworkSettings.Provider>,
);

// Keep the workbench's actual settings navigation and message button. Only
// substitute the intervening pages, which normally load user data via IPC.
vi.mock('@tauri-apps/api/core', async load => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(), isTauri: () => false,
}));
vi.mock('../../drawer/components/DrawerMain', () => ({
  DrawerMain: () => <ChatMessage message={reply('请求未完成：' + lookupFailure)} onRetry={retry} />,
}));
vi.mock('../../drawer/components/DrawerSidebar', () => ({ DrawerSidebar: () => null }));
vi.mock('../../drawer/components/WorkbenchRail', () => ({
  workbenchModules: [], WorkbenchRail: () => null, WorkbenchWindowControls: () => null,
  WorkbenchWindowResizeHandles: () => null, useWorkbenchWindowMaximized: () => false,
}));
vi.mock('../../drawer/components/WorkbenchPluginWorkspace', () => ({ useWorkbenchPluginCatalog: () => ({}) }));
vi.mock('../../cmf/CmfWorkbench', () => ({ CmfWorkbench: () => null }));

// The test runner is DOM-free. Capture the actual click handler emitted by
// React, following AppConfirmation.test.tsx, without changing any settings.
const button = vi.hoisted(() => ({ click: undefined as (() => void) | undefined, exportLog: undefined as (() => Promise<void>) | undefined }));
vi.mock('react/jsx-dev-runtime', async load => {
  const runtime = await load<typeof import('react/jsx-dev-runtime')>();
  return { ...runtime, jsxDEV(...args: Parameters<typeof runtime.jsxDEV>) {
    const props = args[1] as { title?: string; onClick?: () => void };
    if (args[0] === 'button' && props.title === '打开设置中的网络修复') button.click = props.onClick;
    if (args[0] === 'button' && props.title?.startsWith('仅保存到本机')) button.exportLog = props.onClick as () => Promise<void>;
    return runtime.jsxDEV(...args);
  } };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  button.click = undefined;
  button.exportLog = undefined;
});

describe('desktop error log export', () => {
  it('offers the same local-only export on failures and in network settings without passing user content to IPC', async () => {
    expect(render(reply('private', { status: 'completed' }))).not.toContain('导出错误日志');
    expect(render(reply('private'))).toContain('导出错误日志');
    expect(invoke).not.toHaveBeenCalled();
    vi.mocked(invoke).mockResolvedValueOnce(null);
    await button.exportLog!();
    button.exportLog = undefined;
    expect(renderToStaticMarkup(<WorkbenchNetworkSettings />)).toContain('导出错误日志');
    vi.mocked(invoke).mockResolvedValueOnce({ count: 3, partial: false });
    await button.exportLog!();
    expect(vi.mocked(invoke).mock.calls).toEqual([['export_error_log'], ['export_error_log']]);
  });

  it('distinguishes cancellation, empty, partial and successful files and does not echo private errors', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null).mockResolvedValueOnce({ count: 0, partial: false })
      .mockResolvedValueOnce({ count: 1, partial: true }).mockResolvedValueOnce({ count: 3, partial: false })
      .mockRejectedValueOnce(new Error('private location'));
    expect(await saveErrorLog()).toBe('');
    expect(await saveErrorLog()).toContain('暂无错误记录');
    expect(await saveErrorLog()).toContain('部分日志无法读取');
    expect(await saveErrorLog()).toBe('已导出 3 条错误记录。');
    expect(await saveErrorLog()).toBe('导出失败，请选择可写位置并使用 .json 文件名。');
  });
});

describe('model context network repair', () => {
  it('opens only the network settings tab on click, without retrying the request or changing the network', () => {
    vi.stubGlobal('window', { innerWidth: 900 });
    const setShowSettings = vi.fn(), setActiveSettingCategory = vi.fn();
    const html = renderToStaticMarkup(<DrawerShell
      scope={{ setShowSettings, setActiveSettingCategory, snipMode: { active: false }, items: [], calendarEvents: [] }}
      home={{ active: true, setActive: vi.fn() }} pluginsOpen={false} onPluginsOpenChange={vi.fn()}
      canvasItemsRef={{ current: [] }} assetStorageMode="initializing" openCanvasById={vi.fn()}
      appearance={{ theme: 'light', onThemeChange: vi.fn() }} onImportMaterials={vi.fn()}
      onSnip={vi.fn()} onUpdate={vi.fn()} onDismissQuickTools={vi.fn()} />);
    expect(html).toContain(summary);
    expect(html).not.toContain('MODEL_CONTEXT_UNAVAILABLE');
    expect(html).not.toContain('本轮没有返回最终答复');
    expect(setShowSettings).not.toHaveBeenCalled();
    expect(setActiveSettingCategory).not.toHaveBeenCalled();
    expect(button.click).toBeTypeOf('function');
    button.click!();
    expect(setShowSettings.mock.calls).toEqual([[true]]);
    expect(setActiveSettingCategory.mock.calls).toEqual([['network']]);
    expect(resolveWorkbenchSettingsSection(setActiveSettingCategory.mock.calls[0][0]).id).toBe('network');
    expect(retry).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([lookupFailure, '请求未完成: ' + lookupFailure + '。', readFailure, '请求未完成：' + readFailure])(
    'renders the saved transport diagnostic %s without discarding prior progress', failure => {
      const html = render(reply('已保留成果。\r\n' + failure + '\r\n最后完成的步骤是“读取附件”。'));
      expect(html).toContain('已保留成果');
      expect(html).toContain('最后完成的步骤');
      expect(html).toContain(summary);
      expect(html).not.toContain('MODEL_CONTEXT_UNAVAILABLE');
      expect(button.click).toBeTypeOf('function');
    },
  );

  it.each(['模型容量回执格式无效', '模型容量回执超过大小限制', '模型容量请求参数无效',
    '钱包认证未通过，请重新登录', '容量查询未确认（HTTP 503）'])('preserves non-network errors such as %s', reason => {
    const html = render(reply('请求未完成：MODEL_CONTEXT_UNAVAILABLE: ' + reason));
    expect(html).toContain(reason);
    expect(html).not.toContain(summary);
    expect(button.click).toBeUndefined();
  });

  it('does not reinterpret user messages, completed replies or quoted diagnostics', () => {
    for (const message of [
      reply(lookupFailure, { role: 'user', status: 'completed' }),
      reply(lookupFailure, { role: 'user' }),
      reply(readFailure, { status: 'completed' }),
      reply('请检查以下错误：' + lookupFailure),
    ]) {
      const html = render(message);
      expect(html).toContain('MODEL_CONTEXT_UNAVAILABLE');
      expect(html).not.toContain(summary);
      expect(button.click).toBeUndefined();
    }
  });

  it('keeps the separate account change diagnosis actionable', () => {
    const html = render(reply('请求未完成：MODEL_CONTEXT_ACCOUNT_CHANGED: 钱包账户已切换，请重新开始本轮任务'));
    expect(html).toContain('钱包账户已切换，请重新开始本轮任务');
    expect(button.click).toBeUndefined();
  });
});
