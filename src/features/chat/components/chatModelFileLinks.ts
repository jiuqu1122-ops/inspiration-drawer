import type { Link, PhrasingContent, Root, RootContent } from 'mdast';

const extension = /\.(?:blend|3dm|step|stp|iges|igs|obj|fbx|stl|3mf|glb|gltf|c4d|skp|fcstd|usd[acz]?)$/i;
const drive = /^[a-z]:[\\/]/i;
const marker = '#reveal-model=';

function localModel(path: string) {
  return drive.test(path) && extension.test(path) && !/[<>"|?*\x00-\x1f]/.test(path)
    && !path.slice(2).includes(':') && !path.split(/[\\/]/).includes('..');
}

export function modelPathFromLink(url = '') {
  if (!url.startsWith(marker)) return;
  try {
    const path = decodeURIComponent(url.slice(marker.length));
    if (localModel(path)) return path;
  } catch { /* Malformed links stay ordinary text. */ }
}

// Work on Markdown nodes so samples in code blocks and external URLs stay intact.
export function remarkModelFileLinks(options?: { excludeRhinoPreviews: string[] }) {
  const pathKey = (path: string) => path.replace(/\\/g, '/').toLowerCase();
  const excluded = new Set(options?.excludeRhinoPreviews.map(pathKey));
  const previews = new Map<string, string>();
  function modelLink(path: string, children: PhrasingContent[]): Link {
    const key = pathKey(path);
    if (options && /\.3dm$/i.test(path) && !excluded.has(key)) previews.set(key, path);
    return { type: 'link', url: marker + encodeURIComponent(path), children };
  }
  function transform(node: Root | RootContent) {
    if (!('children' in node)) return;
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      if (child.type === 'link') {
        try {
          const path = decodeURIComponent(child.url.replace(/^file:\/\/\/(?=[A-Za-z]:)/i, ''));
          if (localModel(path)) child.url = modelLink(path, child.children).url;
        } catch { /* Keep original URL for normal Markdown handling. */ }
      } else if (child.type === 'inlineCode' && localModel(child.value)) {
        node.children.splice(i, 1, modelLink(child.value, [{ type: 'text', value: child.value.split(/[\\/]/).pop()! }]));
      } else if (child.type === 'text') {
        const parts: PhrasingContent[] = [];
        let end = 0;
        for (const match of child.value.matchAll(/\b[a-z]:[\\/][^\r\n<>:"|?*，。；！？]*?\.(?:blend|3dm|step|stp|iges|igs|obj|fbx|stl|3mf|glb|gltf|c4d|skp|fcstd|usd[acz]?)(?![\w./\\])/gi)) {
          const path = match[0];
          if (!localModel(path)) continue;
          const start = match.index!;
          if (start > end) parts.push({ type: 'text', value: child.value.slice(end, start) });
          parts.push(modelLink(path, [{ type: 'text', value: path.split(/[\\/]/).pop()! }]));
          end = start + path.length;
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
