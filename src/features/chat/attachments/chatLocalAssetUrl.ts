export function chatLocalAssetUrl(source: string): URL | undefined {
  try {
    const url = new URL(source);
    if (url.username || url.password || url.port) return;
    if (url.protocol === 'asset:' && url.hostname === 'localhost') return url;
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname === 'asset.localhost') return url;
  } catch { /* A native file path is also a valid attachment source. */ }
}
