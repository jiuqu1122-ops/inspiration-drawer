import type { PetMotion } from '../../drawer/desktopPetTypes';

export const petPoseNames = ['idle', 'tap', 'drag', 'typing'] as const;

// All cells retain the same canvas and scale, so paws stay anchored between poses.
export function splitPetPoseSheet(image: HTMLImageElement) {
  const w = image.naturalWidth, h = image.naturalHeight;
  if (Math.min(w, h) < 64 || Math.max(w, h) / Math.min(w, h) > 1.15) {
    throw new Error('请使用方形 2×2 动作图，每格一个完整角色。');
  }
  const seen = new Set<string>();
  const poses = {} as Record<typeof petPoseNames[number], PetMotion>;
  for (const [i, name] of petPoseNames.entries()) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 240;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法读取桌宠动作图');
    ctx.drawImage(image, (i % 2) * w / 2, Math.floor(i / 2) * h / 2, w / 2, h / 2, 0, 0, 240, 240);
    const pixels = ctx.getImageData(0, 0, 240, 240);
    const rgba = pixels.data;
    // Accept real alpha or the explicit green-screen color from the artwork prompt.
    const green = (p: number) => rgba[p+1] > 135 && rgba[p+1] - rgba[p] > 72 && rgba[p+1] - rgba[p+2] > 72;
    const corners = [0, 239, 239 * 240, 240 * 240 - 1].map(p => p * 4);
    if (corners.filter(p => rgba[p+3] < 24 || green(p)).length < 3) {
      throw new Error('动作图需要透明或纯绿背景，并在角色四周留白。请修正同一张角色图。');
    }
    // Flood from the exterior so that a green accessory inside the character survives.
    const visited = new Uint8Array(240 * 240);
    const queue: number[] = [];
    const clear = (p: number) => {
      if (visited[p]) return;
      visited[p] = 1;
      if (rgba[4*p+3] < 24 || green(4*p)) { rgba[4*p+3] = 0; queue.push(p); }
    };
    for (let x = 0; x < 240; x++) { clear(x); clear(239*240+x); clear(x*240); clear(x*240+239); }
    for (let j = 0; j < queue.length; j++) {
      const p = queue[j], x = p % 240;
      if (x > 0) clear(p-1);
      if (x < 239) clear(p+1);
      if (p >= 240) clear(p-240);
      if (p < 239*240) clear(p+240);
    }
    let visible = 0;
    for (let p = 3; p < rgba.length; p += 4) if (rgba[p] > 48) visible++;
    if (visible < 576 || visible > 240*240*.9) throw new Error('动作图有空白或未分离的格子，请修正后再创建。');
    ctx.putImageData(pixels, 0, 0);
    const url = canvas.toDataURL('image/png');
    if (seen.has(url)) throw new Error('动作图有完全重复的姿势，请为每个互动绘制不同动作。');
    seen.add(url);
    poses[name] = { url, frames: 1, columns: 1, fps: 1 };
  }
  return poses;
}
