import { env, InferenceSession, Tensor } from 'onnxruntime-web/wasm';
import wasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import moduleUrl from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';

env.wasm.numThreads = 1;
env.wasm.wasmPaths = { wasm, mjs: moduleUrl };
const options = { executionProviders: ['wasm'] };
let models: [InferenceSession, InferenceSession] | undefined;
let cached: { key: string; value: Tensor } | undefined;
type Input = { type: 'init'; encoder: ArrayBuffer; decoder: ArrayBuffer }
  | { type: 'segment'; key: string; width: number; height: number; pixels?: Uint8ClampedArray; points: { x: number; y: number; include: boolean }[] };

self.onmessage = async ({ data }: MessageEvent<Input>) => {
  try {
    if (data.type === 'init') {
      const encoder = await InferenceSession.create(new Uint8Array(data.encoder), options);
      try {
        models = [encoder, await InferenceSession.create(new Uint8Array(data.decoder), options)];
      } catch (error) {
        await encoder.release();
        throw error;
      }
      self.postMessage({ result: 'ready' });
      return;
    }
    if (!models) throw new Error('请先加载 MobileSAM。');
    const { width, height, pixels, key, points } = data;
    if (cached?.key !== key) {
      if (!pixels) throw new Error('缺少用于本地分割的图像。');
      const rgb = new Float32Array(width * height * 3);
      for (let i = 0; i < width * height; i++) {
        rgb[i * 3] = pixels[i * 4]; rgb[i * 3 + 1] = pixels[i * 4 + 1]; rgb[i * 3 + 2] = pixels[i * 4 + 2];
      }
      const output = await models[0].run({ input_image: new Tensor('float32', rgb, [height, width, 3]) });
      cached?.value.dispose();
      cached = { key, value: output.image_embeddings };
    }
    const out = await models[1].run({
      image_embeddings: cached.value,
      point_coords: new Tensor('float32', points.flatMap(p => [p.x * width, p.y * height]).concat(0, 0), [1, points.length + 1, 2]),
      point_labels: new Tensor('float32', [...points.map(p => p.include ? 1 : 0), -1], [1, points.length + 1]),
      mask_input: new Tensor('float32', new Float32Array(256 * 256), [1, 1, 256, 256]),
      has_mask_input: new Tensor('float32', [0], [1]),
      orig_im_size: new Tensor('float32', [height, width], [2]),
    });
    const alpha = new Uint8ClampedArray(width * height);
    const mask = out.masks.data as Float32Array;
    for (let i = 0; i < alpha.length; i++) alpha[i] = mask[i] > 0 ? 255 : 0;
    Object.values(out).forEach(tensor => tensor.dispose());
    self.postMessage({ result: alpha }, { transfer: [alpha.buffer] });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
