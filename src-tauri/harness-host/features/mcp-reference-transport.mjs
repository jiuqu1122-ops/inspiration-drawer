const endpoints = {
  'cmf-kb': 'https://color.samw39.space/mcp/cmf/',
  colorkit: 'https://color.samw39.space/mcp/color/',
};

export function referenceServerConfigured(config, source) {
  return config?.transport === 'streamable-http' && config.enabled !== false
    && Object.hasOwn(endpoints, source) && config.url === endpoints[source];
}

// Both presets share a host that can reject overlapping HTTP requests with
// server_busy. Queue only these fetches, preserving the SDK's auth and signal.
// Never replay a tool call. A failed or cancelled request must release the queue.
let tail = Promise.resolve();
export function queuedReferenceFetch(send = globalThis.fetch) {
  return (url, init) => {
    const result = tail.then(() => {
      init?.signal?.throwIfAborted();
      return send(url, init);
    });
    tail = result.then(() => {}, () => {});
    return result;
  };
}
