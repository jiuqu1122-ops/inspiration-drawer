import { invoke } from '@tauri-apps/api/core';
import { loadLayerImage, makeLayerCanvas } from '../canvas/layers/canvasLayerAssets';
import { maskDataUrl } from './cmfRaster';
import type { CmfPoint, CmfView } from './cmfProject';

export type SegmentPoint = CmfPoint & { include: boolean };
type WorkerReply<T> = { result: T; error?: never } | { error: string; result?: never };

export class CmfMobileSam {
  private worker?: Worker;
  private pending?: (reason: Error) => void;
  private image?: { key: string; width: number; height: number; rgba: Uint8ClampedArray<ArrayBuffer> };
  private encodedKey?: string;

  private request<T>(payload: object, transfer: Transferable[]) {
    if (this.pending) return Promise.reject(new Error('本地分割正在运行。'));
    const worker = this.worker ??= new Worker(new URL('./cmfSegmentationWorker.ts', import.meta.url), { type: 'module' });
    return new Promise<T>((resolve, reject) => {
      const done = () => { this.pending = undefined; worker.onmessage = null; worker.onerror = null; };
      this.pending = error => { done(); reject(error); };
      worker.onmessage = ({ data }: MessageEvent<WorkerReply<T>>) => {
        done();
        if (data.error !== undefined) reject(new Error(data.error));
        else resolve(data.result);
      };
      worker.onerror = event => this.dispose(event.message || '本地分割进程中断。');
      try { worker.postMessage(payload, transfer); }
      catch (error) { this.dispose(String(error)); }
    });
  }

  async load(download: boolean) {
    const encoder = await invoke<ArrayBuffer>('cmf_read_model', { index: 0, download });
    const decoder = await invoke<ArrayBuffer>('cmf_read_model', { index: 1, download });
    await this.request<'ready'>({ type: 'init', encoder, decoder }, [encoder, decoder]);
  }

  async segment(view: CmfView, points: SegmentPoint[]) {
    if (this.image?.key !== view.id) {
      const image = await loadLayerImage(view.image);
      const scale = 1024 / Math.max(view.width, view.height);
      const width = Math.max(1, Math.round(view.width * scale)), height = Math.max(1, Math.round(view.height * scale));
      const { context } = makeLayerCanvas(width, height);
      context.drawImage(image, 0, 0, width, height);
      this.image = { key: view.id, width, height, rgba: new Uint8ClampedArray(context.getImageData(0, 0, width, height).data) };
    }
    const { key, width, height, rgba } = this.image;
    const pixels = this.encodedKey === key ? undefined : rgba.slice();
    const alpha = await this.request<Uint8ClampedArray>({ type: 'segment', key, width, height, pixels, points }, pixels ? [pixels.buffer] : []);
    this.encodedKey = key;
    return maskDataUrl(alpha, width, height);
  }

  dispose(reason = '已停止本地分割。') {
    this.pending?.(new Error(reason));
    this.worker?.terminate();
    this.worker = undefined;
    this.image = undefined;
    this.encodedKey = undefined;
  }
}
