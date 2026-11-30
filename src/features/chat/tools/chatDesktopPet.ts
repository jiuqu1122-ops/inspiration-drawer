import { invoke } from '@tauri-apps/api/core';
import { saveAndShowPersonalPet } from '../../drawer/personalDesktopPets';
import { splitPetPoseSheet } from './desktopPetArtwork';
import type { ChatAttachment } from '../model/chatTypes';

export const desktopPetTool = {
  type: 'function' as const,
  function: {
    name: 'create_desktop_pet',
    description: 'Create, save and show a native interactive desktop pet when the user asks. Use the original image/GIF attachment ID when supplied. For original art, first use generate_image (or edit_image with a reference) to match the requested style and character. Pass latest_generated to use the result of this turn. Use pixels and palette for an intentionally pixel-art character or when image generation is unavailable. The host provides click, drag and typing reactions.',
    parameters: { type: 'object', additionalProperties: false, required: ['label'], properties: {
      label: { type: 'string', minLength: 1, maxLength: 50 },
      attachmentId: { type: 'string', description: 'One of the image IDs from this chat; the original GIF keeps its animation.' },
      layout: { type: 'string', enum: ['single', 'poses_2x2'], description: 'Use poses_2x2 only for an original 2 by 2 pose sheet, ordered idle, tap, drag, typing.' },
      palette: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' } },
      pixels: { type: 'array', minItems: 4, maxItems: 48, items: { type: 'string', pattern: '^[.0-9a-fA-F]{4,48}$' },
        description: 'Equal-width pixel rows. A dot is transparent; hexadecimal digits index the palette starting at zero. Draw a recognizable character matching the description.' },
    } },
  },
};

function canvas2d(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法绘制桌宠图像');
  return ctx;
}

function pixelPet(rows: unknown, colors: unknown) {
  if (!Array.isArray(colors) || !colors.length || colors.length > 16
    || colors.some(color => typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))
    || !Array.isArray(rows) || rows.length < 4 || rows.length > 48
    || rows.some(row => typeof row !== 'string' || !/^[.\da-f]{4,48}$/i.test(row) || row.length !== rows[0].length)
    || rows.every(row => /^\.+$/.test(row))) throw new Error('请提供有效的桌宠像素图和色板');
  const scale = 6;
  const ctx = canvas2d(rows[0].length * scale, rows.length * scale);
  rows.forEach((row: string, y) => Array.from(row).forEach((cell, x) => {
    if (cell === '.') return;
    const color = colors[parseInt(cell, 16)];
    if (!color) throw new Error('桌宠像素图使用了色板中没有的颜色');
    ctx.fillStyle = color;
    ctx.fillRect(x * scale, y * scale, scale, scale);
  }));
  return ctx.canvas.toDataURL('image/png');
}

async function readPetSource(source: string) {
  if (/^https?:\/\//i.test(source)) source = await invoke<string>('cache_web_image', { url: source, name: 'desktop-pet-art' });
  const url = source.startsWith('data:image/') ? source : await invoke<string>('read_local_image_data_url', { path: source });
  if (!/^data:image\/(gif|png|webp|jpeg);base64,/i.test(url)) throw new Error('请使用 PNG、JPEG、WebP 或 GIF 图片附件');
  return url;
}

async function originalPetImage(source: string) {
  const url = await readPetSource(source);
  const gif = url.startsWith('data:image/gif;');
  const fits = url.length <= 5_592_440;
  if (gif && !fits) throw new Error('请使用 4 MiB 以内的 GIF，以保留原动画');
  const image = new Image();
  image.src = url;
  await image.decode();
  if (fits && !url.startsWith('data:image/jpeg;')) return url;
  if (url.startsWith('data:image/webp;') && !fits) throw new Error('请使用 4 MiB 以内的 WebP');
  const scale = Math.min(1, 320 / Math.max(image.naturalWidth, image.naturalHeight));
  const ctx = canvas2d(Math.max(1, Math.round(image.naturalWidth * scale)), Math.max(1, Math.round(image.naturalHeight * scale)));
  ctx.drawImage(image, 0, 0, ctx.canvas.width, ctx.canvas.height);
  return ctx.canvas.toDataURL('image/png');
}

export async function createChatDesktopPet(args: Record<string, unknown>, images: ChatAttachment[], id: string, signal: AbortSignal) {
  const label = typeof args.label === 'string' ? args.label.trim() : '';
  if (!label || Array.from(label).length > 50) throw new Error('桌宠名称需要 1 至 50 个字符');
  let url: string;
  if (args.layout === 'poses_2x2' && !args.attachmentId) throw new Error('请先生成桌宠动作图，再按图片 ID 装配');
  if (args.attachmentId !== undefined) {
    const image = images.find(item => item.id === args.attachmentId);
    if (!image) throw new Error('请从本对话选择一个有效的图片附件');
    if (args.layout === 'poses_2x2') {
      const sheet = new Image();
      sheet.src = await readPetSource(image.path);
      await sheet.decode();
      const { idle, ...reactions } = splitPetPoseSheet(sheet);
      signal.throwIfAborted();
      return saveAndShowPersonalPet(label, idle.url, id, reactions);
    }
    url = await originalPetImage(image.path);
  } else {
    url = pixelPet(args.pixels, args.palette);
  }
  signal.throwIfAborted();
  return saveAndShowPersonalPet(label, url, id);
}
