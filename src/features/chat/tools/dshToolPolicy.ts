import manifest from '../../../../src-tauri/harness-host/tool-policies.json';

// This reviewed build-time manifest is shared with Native. Model arguments and
// installed tool schemas cannot widen the set of concurrent product handlers.
const valid = manifest.version === 1 && manifest.maxParallel === 4 && Array.isArray(manifest.tools)
  && manifest.tools.length <= 64 && manifest.tools.every(tool => tool && typeof tool === 'object'
    && Object.keys(tool).length === 3 && typeof tool.name === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/u.test(tool.name)
    && tool.readOnly === true && tool.concurrencySafe === true)
  && new Set(manifest.tools.map(tool => tool.name)).size === manifest.tools.length;
export const maxParallelDshReads = valid ? 4 : 1;
const reads = new Set(valid ? manifest.tools.map(tool => tool.name) : []);
export const isParallelDshRead = (name: string) => maxParallelDshReads === 4 && reads.has(name);
