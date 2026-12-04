import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatModelAssetUrl } from './chatGlbAsset';
import { parseChatGlb } from './chatGlbViewer';

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => 'asset:' + path }));
afterEach(() => vi.unstubAllGlobals());

// A complete GLB 2 container with one triangle. Extra definitions let us
// exercise the actual GLTFLoader resource policy without any network fixture.
function triangle(extra: Record<string, unknown> = {}) {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const json = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' },
    buffers: [{ byteLength: positions.byteLength }], bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], ...extra }));
  const length = Math.ceil(json.length / 4) * 4;
  const bytes = new Uint8Array(28 + length + positions.byteLength);
  const header = new DataView(bytes.buffer);
  header.setUint32(0, 0x676c5446);
  header.setUint32(4, 2, true);
  header.setUint32(8, bytes.length, true);
  header.setUint32(12, length, true);
  header.setUint32(16, 0x4a534f4e);
  bytes.fill(32, 20, 20 + length);
  bytes.set(json, 20);
  header.setUint32(20 + length, positions.byteLength, true);
  header.setUint32(24 + length, 0x42494e00);
  bytes.set(new Uint8Array(positions.buffer), 28 + length);
  return bytes.buffer;
}

describe('GLB chat preview', () => {
  it('loads an embedded mesh using Three.js', async () => {
    const gltf = await parseChatGlb(triangle());
    expect(gltf.scene.children[0].type).toBe('Mesh');
  });
  it.each([
    { buffers: [{ uri: 'external.bin' }] },
    { images: [{ uri: 'https://example.org/map.png' }] },
    { images: [{ uri: 'blob:document-supplied' }] },
    { images: [{ uri: 'http://asset.localhost/example.png' }] },
  ])('rejects document-supplied external resources before loading', async extra => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(parseChatGlb(triangle(extra))).rejects.toThrow('资源已嵌入');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects text glTF and incomplete binary responses', () => {
    expect(() => parseChatGlb(new TextEncoder().encode('{"asset":{"version":"2.0"}}').buffer)).toThrow('GLB 2.0');
    expect(() => parseChatGlb(triangle().slice(0, 25))).toThrow('GLB 2.0');
  });
  it('converts local drive paths and never uses a remote URL or a share as an asset', () => {
    expect(chatModelAssetUrl(String.raw`\\?\C:\模型\安装板.glb`, 'glb')).toBe(String.raw`asset:C:\模型\安装板.glb`);
    for (const path of ['https://example.org/x.glb', '//server/share/x.glb', String.raw`\\server\share\x.glb`, 'x.glb']) {
      expect(chatModelAssetUrl(path, 'glb')).toBeUndefined();
    }
    expect(chatModelAssetUrl('/models/plate.png', 'png')).toBe('asset:/models/plate.png');
  });
});
