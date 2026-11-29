import type { PrototypeDocument } from './prototypeSchema';

/** Call only when the brief actually asks for interaction. Captures, static
 * Sketch artboards, and persisted v1 documents do not have this requirement. */
export function assertReachablePrototypeFlow(doc: PrototypeDocument): void {
  // parsePrototype has already checked IDs, parents, depth and action targets.
  // A control in a noninitial tab is NOT enabled just because its screen is.
  // Groups cannot nest, and setState is local: scopes suffice, without taking
  // the Cartesian product of the states of all the independent groups.
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  function scope(id: string): string {
    const node = nodes.get(id);
    return !node || node.kind === 'state' ? id : scope(node.parentId);
  }
  function screen(id: string): string {
    const node = nodes.get(id);
    return node ? screen(node.parentId) : id;
  }
  const edges = new Map<string, { to: string; action: boolean }[]>();
  function link(from: string, to: string, action: boolean) {
    const list = edges.get(from) ?? [];
    list.push({ to, action });
    edges.set(from, list);
  }
  for (const node of doc.nodes) {
    if (node.kind === 'stateGroup') link(scope(node.id), node.initialStateId!, false);
  }
  for (const action of doc.interactions) {
    const from = scope(action.sourceId);
    if (action.action === 'setState') link(from, action.stateId!, true);
    if ((action.action === 'navigate' || action.action === 'openOverlay') && screen(from) !== action.targetId) {
      link(from, action.targetId!, true);
    }
    // Back/close are useful continuations, but cannot establish a flow on
    // first entry. They can only return to scopes already visited.
  }
  const reachable = new Set([doc.startScreenId]);
  let hasAction = false;
  for (const from of reachable) {
    for (const edge of edges.get(from) ?? []) {
      reachable.add(edge.to);
      hasAction ||= edge.action;
    }
  }
  if (!hasAction) throw new Error(`交互原型从 ${doc.startScreenId} 的初始状态没有可操作流程。请给可见控件绑定到另一页面、弹窗或不同组件状态的动作；仅返回、关闭或跳到本页不产生结果。`);
  const orphan = doc.interactions.find(action => !reachable.has(scope(action.sourceId)));
  if (orphan) throw new Error(`交互控件 ${orphan.sourceId} 所在的页面或状态从 ${doc.startScreenId} 不可达。请接通入口或删除无效绑定；独立的静态参考画板无需绑定。`);
}
