import { open, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';

export const themeSlots = ['intro', 'sidebar', 'composer', 'logo', 'profile', 'avatar', 'idle'];
const media = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.webm': 'video/webm', '.mp4': 'video/mp4', '.wav': 'audio/wav', '.mp3': 'audio/mpeg' };

export function parseThemeViews(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length
    || Object.entries(value).some(([slot, html]) => !themeSlots.includes(slot) || typeof html !== 'string'
      || !html.trim() || Buffer.byteLength(html) > 32_000)) throw new Error('主题组件的位置或 HTML 声明无效。');
  return value;
}

// Use artwork only from the local installation. Do not ship third-party media in the application.
export const holoViews = {
  sidebar: '<style>img{position:absolute;bottom:0;width:100%;height:100%;object-fit:cover;object-position:bottom}</style><img src="{{asset:assets/wheat.png}}" alt="">',
  avatar: '<style>img{height:100%;width:100%;object-fit:cover;border-radius:50%}</style><img src="{{asset:assets/avatar.jpg}}" alt="">',
  logo: '<style>img{width:100%;height:100%;object-fit:contain;animation:float 5s ease-in-out infinite}@keyframes float{50%{transform:translateY(5px)}}@media(prefers-reduced-motion:reduce){img{animation:none}}</style><img src="{{asset:assets/logo.png}}" alt="">',
  composer: `<style>button,img{width:100%;height:100%;background:none;border:0;padding:0;cursor:pointer}img{object-fit:contain;transform:translateY(48%);transition:transform .25s}button:is(:hover,:focus-visible) img,html[data-chat=busy] img{transform:translateY(8%)}@media(prefers-reduced-motion:reduce){img{transition:none}}</style>
    <button aria-label="听赫萝说话"><img src="{{asset:assets/peek.png}}" alt=""></button><audio src="{{asset:assets/peek-voice.wav}}"></audio>
    <script>document.querySelector('button').onclick=()=>{const a=document.querySelector('audio');a.currentTime=0;a.play().catch(()=>{})}</script>`,
  idle: '<style>video{width:100%;height:100%;object-fit:contain}</style><video src="{{asset:素材/动画/赫萝开心.webm}}" autoplay loop muted playsinline></video>',
  profile: `<style>#holo-profile-card{position:relative!important;inset:auto!important;width:100%!important}</style><script>
    const AVATAR_SRC="{{asset:assets/avatar.jpg}}", INTRO_SRC="{{asset:assets/intro.jpg}}";
    {{holo:profile}}
    const card=createProfileCard();document.body.append(card.root);card.enter('赫萝',null,0);
    </script>`,
  intro: `<style>canvas{width:100%;height:100%;object-fit:cover}</style><canvas width="1920" height="1080"></canvas>
    <script>{{holo:intro}}
    (async()=>{const scene=await createIntroScene(document.querySelector('canvas'),"{{asset:assets/intro.jpg}}");
    const start=performance.now();function draw(now){const t=(now-start)/1000;if(t>=scene.duration){parent.postMessage({type:'drawer-theme-finished'},'*');return}scene.seek(t);requestAnimationFrame(draw)}requestAnimationFrame(draw)})().catch(()=>parent.postMessage({type:'drawer-theme-finished'},'*'))</script>`,
};

async function readMember(root, name, maxBytes) {
  if (name.split('/').some(p => !p || p === '.' || p === '..' || /[\\:\x00-\x1f]/u.test(p))) throw new Error('主题资源路径无效。');
  const path = await realpath(join(root, name));
  const rel = relative(root, path);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('主题资源必须位于插件包内。');
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    // pnpm installs regular package files as hard links to its content store.
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) throw new Error('主题组件资源超出大小限制。');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('主题组件资源读取中断。');
      offset += bytesRead;
    }
    return bytes;
  } finally { await file.close(); }
}

export async function renderThemeDocument(root, template, holo) {
  let html = template;
  if (holo && html.includes('{{holo:')) {
    const isIntro = html.includes('{{holo:intro}}');
    const source = (await readMember(root, 'client.js', 900_000)).toString('utf8').replaceAll('\r\n','\n');
    const startText = isIntro ? 'async function createIntroScene(canvas, HOLO_SRC)' : 'function createProfileCard()';
    const endText = isIntro ? 'return { seek: render, duration: DURATION };' : '        root,\n      }';
    const start = source.indexOf(startText);
    const end = source.indexOf(endText, start);
    if (start < 0 || end < start) throw new Error('当前主题版本的 Web 组件入口不匹配。');
    html = html.replace(isIntro ? '{{holo:intro}}' : '{{holo:profile}}', () => source.slice(start, end + endText.length) + '\n}');
  }
  let size = 0;
  for (const token of new Set(html.match(/\{\{asset:[^{}]{1,200}\}\}/gu) ?? [])) {
    const name = token.slice(8,-2);
    const mime = media[extname(name).toLowerCase()];
    if (!mime) throw new Error('主题组件资源类型无效。');
    const bytes = await readMember(root, name, 6 * 1024 * 1024 - size);
    size += bytes.length;
    const url = 'data:' + mime + ';base64,' + bytes.toString('base64');
    const count = html.split(token).length - 1;
    if (html.length + count * (url.length - token.length) > 9 * 1024 * 1024) throw new Error('主题组件超出大小限制。');
    html = html.replaceAll(token, () => url);
  }
  return html;
}
