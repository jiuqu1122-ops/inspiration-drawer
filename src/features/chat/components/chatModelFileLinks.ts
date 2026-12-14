import type { Link, PhrasingContent, Root, RootContent } from 'mdast';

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
function localPath(input: string) {
  const path = input.replace(/(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?|[\\/])$/i, '');
  const prefix = path.match(root)?.[0];
  if (!prefix || path.length > 3072) return;
  const parts = path.slice(prefix.length).split(/[\\/]/);
  if (parts.length > 48 || parts.some(part => !part || part.length > 255 || unsafe.test(part)
    || /[. ]$/.test(part) || device.test(part))) return;
  return path;
}

function namedPath(url: string) {
  const value = url.replace(/^(?:file:\/\/\/|\/)(?=[a-z]:[\\/])/i, '');
  try {
    return localPath(decodeURIComponent(value.replace(/^%(LOCALAPPDATA|USERPROFILE)%/i, '%25$1%25')));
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

// Work on Markdown nodes so samples in code blocks and external URLs stay intact.
export function remarkReplyFileLinks(options?: { excludeRhinoPreviews: string[] }) {
  const pathKey = (path: string) => path.replace(/\\/g, '/').toLowerCase();
  const excluded = new Set(options?.excludeRhinoPreviews.map(pathKey));
  const previews = new Map<string, string>();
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
        const path = namedPath(child.url);
        if (path) child.url = fileMarker + encodeURIComponent(path);
      } else if (child.type === 'link' || child.type === 'definition') {
        const path = namedPath(child.url);
        const link = path && fileLink(path);
        if (link) child.url = link.url;
      } else if (child.type === 'linkReference') {
        continue;
      } else if (child.type === 'inlineCode') {
        const path = localPath(child.value);
        const link = path && fileLink(path);
        if (link) node.children.splice(i, 1, link);
      } else if (child.type === 'text') {
        const parts: PhrasingContent[] = [];
        let end = 0;
        for (const match of child.value.matchAll(inProse)) {
          const path = localPath(match[0]);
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
