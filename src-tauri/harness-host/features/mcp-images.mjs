import { Buffer } from 'node:buffer';

// Leave room for JSON metadata and base64 expansion on the desktop IPC channel.
const MAX_COUNT = 20;
const MAX_TOTAL = 5.5 * 1024 * 1024;
const MAX_IMAGE = 2 * 1024 * 1024;
const MAX_INPUT = 24 * 1024 * 1024;
const MAX_SIDE = 2048;
const formats = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpeg'], ['image/webp', 'webp'], ['image/gif', 'gif'],
]);

function rasterFormat(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (/^GIF8[79]a$/u.test(bytes.toString('latin1', 0, 6))) return 'gif';
}

async function compactPng({ data, mimeType }, budget, signal) {
  if (typeof data !== 'string' || !data || data.length > MAX_INPUT * 4 / 3) return;
  const input = Buffer.from(data, 'base64');
  const format = rasterFormat(input);
  if (!format || (mimeType && formats.get(mimeType) !== format) || input.toString('base64') !== data) return;
  const { default: sharp } = await import('sharp');
  const image = sharp(input, { limitInputPixels: 32 * 1024 * 1024, failOn: 'warning' });
  const metadata = await image.metadata();
  if (metadata.format !== format) return;
  let size = Math.min(MAX_SIDE, Math.max(metadata.width, metadata.height));
  while (size > 0) {
    signal.throwIfAborted();
    const png = await image.clone().rotate().resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
      .png().toBuffer();
    if (png.length <= budget) return png;
    size = Math.floor(size * Math.sqrt(budget / png.length) * 0.9);
  }
}

// Admit only protocol image blocks and resource blobs. In particular, arbitrary
// structuredContent and server-provided top-level fields cannot inject images.
export async function projectMcpResult(name, result, signal) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const binary = new Set();
  const images = new Map();
  const collect = (data, mimeType, image) => {
    if (typeof data !== 'string' || !data) return;
    binary.add(data);
    if (image && !images.has(data)) images.set(data, { data, mimeType });
  };
  const resource = block => collect(block?.blob, block?.mimeType,
    !block?.mimeType || (typeof block.mimeType === 'string' && block.mimeType.startsWith('image/')));
  if (Array.isArray(result.content)) for (const block of result.content) {
    if (block?.type === 'image' || block?.type === 'audio') collect(block.data, block.mimeType, block.type === 'image');
    if (block?.type === 'resource') resource(block.resource);
  }
  if (name === 'read_mcp_resource' && Array.isArray(result.contents)) for (const item of result.contents) resource(item);
  if (!binary.size && !Object.hasOwn(result, 'transientMcpImages')) return result;
  const safe = { ...result };
  delete safe.transientMcpImages;
  if (!binary.size) return safe;

  const transientMcpImages = [];
  let remaining = MAX_TOTAL;
  let slots = Math.min(MAX_COUNT, images.size);
  for (const image of images.values()) {
    if (!slots) break;
    const budget = Math.min(MAX_IMAGE, Math.floor(remaining / slots--));
    signal.throwIfAborted();
    // A malformed preview must not turn a successful tool write into an unknown outcome.
    const png = await compactPng(image, budget, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (!png) continue;
    remaining -= png.length;
    transientMcpImages.push('data:image/png;base64,' + png.toString('base64'));
    image.index = transientMcpImages.length;
  }
  // MCP servers may echo the same payload in structured output and text.
  // Omit those copies as well, preserving the order and identity of valid views.
  const scrubbed = JSON.parse(JSON.stringify(safe, (_key, value) => {
    if (typeof value !== 'string' || !value) return value;
    const marker = data => images.get(data)?.index ? '[image ' + images.get(data).index + ']' : '[binary omitted]';
    if (binary.has(value)) return marker(value);
    for (const data of binary) if (data.length >= 32 && value.length >= data.length) value = value.replaceAll(data, marker(data));
    return value;
  }));
  const imageCount = transientMcpImages.length;
  return { ...scrubbed, source: 'mcp', nativeTool: name, imageCount,
    ...(imageCount && { transientMcpImages }),
    ...(imageCount < images.size && { imageNotice: '部分图片格式无效、超出大小或数量限制，已省略。' }) };
}
