import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { AppConfirmationHost, confirm } from './AppConfirmation';

// Vitest runs without a DOM. Read the live queue during SSR and retain the rendered close action.
vi.mock('react', async load => {
  const react = await load<typeof import('react')>();
  return { ...react, useSyncExternalStore: (subscribe: Parameters<typeof react.useSyncExternalStore>[0], read: () => unknown) =>
    react.useSyncExternalStore(subscribe, read, read) };
});
const actions = vi.hoisted(() => ({ close: undefined as (() => void) | undefined }));
vi.mock('react/jsx-dev-runtime', async load => {
  const runtime = await load<typeof import('react/jsx-dev-runtime')>();
  return { ...runtime, jsxDEV(...args: Parameters<typeof runtime.jsxDEV>) {
    const props = args[1] as { className?: string; onClick?: () => void };
    if (args[0] === 'button' && props.className === 'chat-prompt__close') actions.close = props.onClick;
    return runtime.jsxDEV(...args);
  } };
});

it('keeps the native dialog, custom labels and default cancellation when closing a queued confirmation', async () => {
  const first = confirm('第一项', { title: '确认替换', cancelLabel: '保留原件', okLabel: '替换' });
  const second = confirm('第二项');
  const html = renderToStaticMarkup(<AppConfirmationHost />);
  expect(html).toMatch(/<dialog.*chat-prompt__header.*关闭并取消.*chat-approval__copy.*确认替换.*第一项.*chat-approval__actions.*autofocus="".*保留原件.*替换/s);
  const close = actions.close!;
  close();
  await expect(first).resolves.toBe(false);
  close();
  expect(renderToStaticMarkup(<AppConfirmationHost />)).toContain('第二项');
  actions.close!();
  await expect(second).resolves.toBe(false);
  expect(renderToStaticMarkup(<AppConfirmationHost />)).toBe('');
});
