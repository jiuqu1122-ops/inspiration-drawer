import { useState, type SetStateAction } from 'react';
import { newCmfProject, type CmfProject } from './cmfProject';

type Step = { project: CmfProject; imageBytes: number };
type History = { project: CmfProject; past: Step[]; future: Step[]; field?: string; time?: number };
export const beginHistory = (project: CmfProject): History => ({ project, past: [], future: [] });

// Edits share immutable image data. Bound the extra images kept alive by removals or replacements.
function imageCost(previous: CmfProject, current: CmfProject) {
  if (previous.views === current.views) return 0;
  let cost = 0;
  for (const view of previous.views) {
    const next = current.views.find(v => v.id === view.id);
    if (view === next) continue;
    if (view.image !== next?.image) cost += view.image.length;
    if (view.idImage !== next?.idImage) cost += view.idImage?.length ?? 0;
    if (view.overlays && view.overlays !== next?.overlays) {
      const retained = new Set(next?.overlays?.map(layer => layer.image));
      for (const layer of view.overlays) {
        if (retained.has(layer.image)) continue;
        cost += layer.image.length;
        retained.add(layer.image);
      }
    }
    if (view.marks === next?.marks) continue;
    const masks = new Map(next?.marks.map(mark => [mark.partId, mark.mask]));
    for (const mark of view.marks) {
      if (mark.mask && mark.mask !== masks.get(mark.partId)) cost += mark.mask.length;
    }
  }
  return cost;
}

function push(stack: Step[], previous: CmfProject, current: CmfProject) {
  const steps = [...stack.slice(-39), { project: previous, imageBytes: imageCost(previous, current) }];
  let total = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    total += steps[i].imageBytes;
    if (total > 192 * 1024 ** 2) return steps.slice(i + 1);
  }
  return steps;
}

export function recordProject(state: History, change: SetStateAction<CmfProject>, field?: string, time = Date.now()): History {
  const project = typeof change === 'function' ? change(state.project) : change;
  if (state.project === project) return state;
  const merge = field && field === state.field && time - (state.time ?? 0) < 1200;
  let past = state.past;
  if (!merge) past = push(past, state.project, project);
  else if (past.length && state.project.views !== project.views) {
    // A merged gesture may replace or remove an image after its first frame.
    past = push(past.slice(0, -1), past[past.length - 1].project, project);
  }
  return { project, past, future: [], field, time };
}

export function stepHistory(state: History, direction: 'undo' | 'redo'): History {
  const undo = direction === 'undo';
  const stack = undo ? state.past : state.future;
  if (!stack.length) return state;
  const { project } = stack[stack.length - 1];
  const opposite = push(undo ? state.future : state.past, state.project, project);
  return { project, past: undo ? stack.slice(0, -1) : opposite, future: undo ? opposite : stack.slice(0, -1) };
}

export function useCmfHistory() {
  const [history, setHistory] = useState(() => beginHistory(newCmfProject()));
  return {
    project: history.project,
    setProject(change: SetStateAction<CmfProject>, field?: string) {
      const time = Date.now();
      setHistory(state => recordProject(state, change, field, time));
    },
    loadProject(project: CmfProject) { setHistory(beginHistory(project)); },
    canUndo: !!history.past.length,
    canRedo: !!history.future.length,
    step(direction: 'undo' | 'redo') { setHistory(state => stepHistory(state, direction)); },
  };
}
