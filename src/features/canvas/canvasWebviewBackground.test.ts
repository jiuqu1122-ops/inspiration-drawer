import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getCanvasWebviewBackgroundColor, syncCanvasWebviewBackground } from './canvasWebviewBackground';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }));

describe('canvas WebView compositor backplate', () => {
  it('uses opaque canvas-matched colors and restores transparent drawer mode', () => {
    expect(getCanvasWebviewBackgroundColor(true, false)).toEqual([250, 250, 249, 255]);
    expect(getCanvasWebviewBackgroundColor(true, true)).toEqual([36, 36, 36, 255]);
    expect(getCanvasWebviewBackgroundColor(false, false)).toEqual([0, 0, 0, 0]);
    expect(getCanvasWebviewBackgroundColor(false, true)).toEqual([0, 0, 0, 0]);
  });
  it('switches native clipping and the WebView background in the same command', async () => {
    await syncCanvasWebviewBackground(true, true);
    await syncCanvasWebviewBackground(false, true);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenNthCalledWith(1, 'set_main_webview_background', { color: [36, 36, 36, 255] });
    expect(invoke).toHaveBeenNthCalledWith(2, 'set_main_webview_background', { color: [0, 0, 0, 0] });
  });
});
