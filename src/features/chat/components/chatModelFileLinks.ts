import type { Link, PhrasingContent, Root, RootContent } from 'mdast';
import type { Processor } from 'unified';
import type { ChatGeneratedFile } from '../model/chatTypes';

const extension = /\.(?:blend|3dm|step|stp|iges|igs|obj|fbx|stl|3mf|glb|gltf|c4d|skp|fcstd|usd[acz]?)$/i;
export const isModelFileName = (name: string) => extension.test(name);
const drive = /^[a-z]:[\\/]/i;
const modelMarker = '#reveal-model=';
const fileMarker = '#reveal-file=';
const root = /^(?:[a-z]:|%LOCALAPPDATA%|%USERPROFILE%|\.)[\\/]/i;
const unsafe = /[<>"|?*:\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u;
const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)/i;

// Only complete local paths can become links. Never turn commands, UNC/device
// paths or arbitrary environment variables into native operations.
export function localPath(input: string) {
  const path = input.replace(/(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?|[\\/])$/i, '');
  const prefix = path.match(root)?.[0];
  if (!prefix || path.length > 3072) return;
  const parts = path.slice(prefix.length).split(/[\\/]/);
  if (parts.length > 48 || parts.some(part => !part || part.length > 255 || unsafe.test(part)
    || /[. ]$/.test(part) || device.test(part))) return;
  return path;
}

export type ReplyFile = Pick<ChatGeneratedFile, 'path' | 'sourcePath' | 'name'>;
const pathKey = (path: string) => path.replace(/\\/g, '/').toLowerCase();

// present copies originals to a protected delivery directory. Only use files
// attached to this message. Absolute paths require an exact path or sourcePath;
// a short link must identify one file and cannot navigate out of the workspace.
function deliveredPath(input: string, files?: ReplyFile[]) {
  const direct = localPath(input);
  if (!files?.length) return direct;
  const key = pathKey(direct ?? input);
  if (direct && !key.startsWith('./')) {
    const exact = files.find(file => pathKey(file.path) === key);
    if (exact) return exact.path;
    const matches = files.filter(file => file.sourcePath && pathKey(file.sourcePath) === key);
    return matches.length === 1 ? matches[0].path : direct;
  }
  const relative = key.replace(/^(?:(?:sandbox:)?\/mnt\/data\/|\.\/)/, '');
  if (!relative || relative.startsWith('%') || localPath('./' + relative) !== './' + relative) return direct;
  const matches = files.filter(file => [file.name, file.path, file.sourcePath].some(candidate =>
    candidate && ('/' + pathKey(candidate)).endsWith('/' + relative)));
  return matches.length === 1 ? matches[0].path : direct;
}

function namedPath(url: string, files?: ReplyFile[]) {
  const value = url.replace(/^(?:file:\/\/\/|\/)(?=[a-z]:[\\/])/i, '');
  try {
    const input = decodeURIComponent(value.replace(/^%(LOCALAPPDATA|USERPROFILE)%/i, '%25$1%25'));
    return deliveredPath(input, files);
  } catch { /* Malformed links stay ordinary text. */ }
}

export function replyPathFromLink(url = '') {
  const model = url.startsWith(modelMarker);
  if (!model && !url.startsWith(fileMarker)) return;
  const path = namedPath(url.slice((model ? modelMarker : fileMarker).length));
  if (path && model === (drive.test(path) && extension.test(path))) return { path, model };
}

// In prose, spaces are unambiguous up to a filename extension. Directory
// names with spaces should use inline code or a named Markdown link.
const proseStart = /(?<![\w/\\:%])(?:[a-z]:|%LOCALAPPDATA%|%USERPROFILE%)[\\/]/;
const fileName = /[^\r\n<>:"|?*，。；！？、]{1,3072}?\.[a-z0-9]{1,16}(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?)?/;
const folderName = /[^\s<>:"|?*，。；！？、,;!)\]】）']{1,3072}/;
const proseEnd = /(?=$|[\s，。；！？、,;!?)\]】）"']|\.(?:\s|$))/;
const inProse = new RegExp(proseStart.source + '(?:' + fileName.source + '|' + folderName.source + ')' + proseEnd.source, 'gi');

// CommonMark consumes the separator in e.g. C:\work\.cache before link and
// text nodes reach the transformer. Restore it at escape time, when we can
// still distinguish a literal dot from an escaped dot and a doubled slash.
const windowsPathTail = /(?:^(?:file:\/\/\/|\/)|(?<![\w/\\:%]))(?:[a-z]:|%LOCALAPPDATA%|%USERPROFILE%|\.)(?:\\[^\\/<>"|?*:\r\n]+)*$/i;

// Work on Markdown nodes so samples in code blocks and external URLs stay intact.
export function remarkReplyFileLinks(this: Processor, options?: { excludeRhinoPreviews: string[]; files?: ReplyFile[] }) {
  (this.data().fromMarkdownExtensions ??= []).push({
    enter: {
      characterEscapeValue(token) {
        const text = this.stack[this.stack.length - 1];
        const punctuation = this.sliceSerialize(token);
        if (text.type !== 'text' || punctuation === '\\' || punctuation === '/' || unsafe.test(punctuation)) return;
        const prefix = windowsPathTail.exec(text.value.slice(-3072))?.[0];
        if (!prefix) return;
        // Link destinations have their own buffer. In running text an earlier
        // filename must not change how subsequent Markdown escapes are read.
        if (this.stack[this.stack.length - 2]?.type !== 'fragment'
          && /[，。；！？、]|\.[a-z0-9]{1,16}\s|\s$/i.test(prefix)) return;
        // In part\(v2\).3dm both parentheses are Markdown escapes.
        // A separator before a directory like \(old)\ stays literal.
        if (punctuation === ')' && /[^\\/:]\\\([^\\()]*$/.test(prefix)) {
          const open = text.value.lastIndexOf('\\(');
          text.value = text.value.slice(0, open) + text.value.slice(open + 1);
          return;
        }
        text.value += '\\';
      },
    },
  });
  const excluded = new Set(options?.excludeRhinoPreviews.map(pathKey));
  const previews = new Map<string, string>();
  const files = options?.files?.filter(file => drive.test(file.path) && localPath(file.path) === file.path);
  function fileLink(path: string): Link | undefined {
    const model = drive.test(path) && extension.test(path);
    if (!model && !options) return;
    const key = pathKey(path);
    if (model && options && /\.3dm$/i.test(path) && !excluded.has(key)) previews.set(key, path);
    return { type: 'link', url: (model ? modelMarker : fileMarker) + encodeURIComponent(path),
      children: [{ type: 'text', value: path.split(/[\\/]/).pop()! }] };
  }
  function transform(node: Root | RootContent) {
    if (!('children' in node)) return;
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      if (child.type === 'image') {
        const path = namedPath(child.url, files);
        if (path) child.url = fileMarker + encodeURIComponent(path);
      } else if (child.type === 'link' || child.type === 'definition') {
        const path = namedPath(child.url, files);
        const link = path && fileLink(path);
        if (link) child.url = link.url;
      } else if (child.type === 'linkReference') {
        continue;
      } else if (child.type === 'inlineCode') {
        const path = deliveredPath(child.value, files);
        const link = path && fileLink(path);
        if (link) node.children.splice(i, 1, link);
      } else if (child.type === 'text') {
        const parts: PhrasingContent[] = [];
        let end = 0;
        for (const match of child.value.matchAll(inProse)) {
          const path = deliveredPath(match[0], files);
          const link = path && fileLink(path);
          if (!link) continue;
          const start = match.index!;
          if (start > end) parts.push({ type: 'text', value: child.value.slice(end, start) });
          parts.push(link);
          end = start + match[0].length;
        }
        if (end) {
          if (end < child.value.length) parts.push({ type: 'text', value: child.value.slice(end) });
          node.children.splice(i, 1, ...parts);
          i += parts.length - 1;
        }
      } else transform(child);
    }
  }
  return (root: Root) => {
    previews.clear();
    transform(root);
    for (const path of previews.values()) {
      root.children.push({ type: 'paragraph', children: [], data: { hProperties: { dataRhinoPreview: path } } });
    }
  };
}
