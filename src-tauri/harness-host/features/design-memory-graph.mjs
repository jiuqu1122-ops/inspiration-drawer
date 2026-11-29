// Reuse the pinned DSH memory plugin's graph projection with an in-memory
// adapter. The app supplies the rows from its own SQLite management view.
const { MemoryStore } = await import(new URL('./store.js', import.meta.resolve('dsh-memory')).href);

export async function handleDesignMemoryGraph({ records }) {
  if (!Array.isArray(records) || records.length > 30) throw new Error('记忆关系图最多显示 30 条记录。');
  const items = [];
  const ids = new Set();
  for (const record of records) {
    if (!record || typeof record.id !== 'string' || !record.id || ids.has(record.id)
      || !['drawer-image', 'chat-design'].includes(record.kind) || !['project', 'long-term'].includes(record.scope)
      || typeof record.sourceId !== 'string' || !record.sourceId || !Array.isArray(record.tags)) {
      throw new Error('无效的设计记忆记录。');
    }
    ids.add(record.id);
    const project = record.scope === 'project' ? record.projectId : null;
    if (record.scope === 'project' && (typeof project !== 'string' || !project)) throw new Error('项目记忆缺少项目标识。');
    items.push({
      id: record.id, kind: record.kind, status: 'active', content: '', sourceId: record.sourceId,
      scope: record.scope, project, links: [],
      tags: new Set(record.tags.filter(tag => typeof tag === 'string').map(tag => tag.trim().toLowerCase()).filter(Boolean)),
    });
  }
  for (const [index, a] of items.entries()) {
    for (const b of items.slice(index + 1)) {
      if (a.scope !== b.scope || a.project !== b.project) continue;
      const sameSource = a.kind === b.kind && a.sourceId === b.sourceId;
      if (!sameSource && ![...a.tags].some(tag => b.tags.has(tag))) continue;
      a.links.push({ id: b.id, kind: 'related' });
      b.links.push({ id: a.id, kind: 'related' });
    }
  }
  const { edges } = await MemoryStore.prototype.graph.call({ list: async () => items }, 'drawer');
  return { edges };
}
