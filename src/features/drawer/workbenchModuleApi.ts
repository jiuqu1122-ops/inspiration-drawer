import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef } from 'react';
import { listAssets } from '../../services/assetsApi';
import { DEFAULT_LIBRARY_ID, listCanvases } from '../../services/canvasApi';
import type { BufferItem } from '../../types';
import type { CanvasImageItem } from '../canvasModel';
import type { CalendarScheduleEvent } from '../calendarModel';
import type { CmfProject } from '../cmf/cmfProject';
import { readFloatingNoteSnapshot, readOpenFloatingNoteLabels } from '../floatingNotes';
import type { ModuleApiScope } from './drawerNativeExtensions';

type ListOptions = { limit: number; offset: number; query?: string; from?: string; to?: string };
type ModuleRequest = { id: string; scope: ModuleApiScope } & (
  { action: 'list'; args: ListOptions } | { action: 'open'; args: { target?: string } } | { action: 'current' });
type ModuleContext = {
  storage: 'sqlite' | 'json' | 'initializing';
  assets: readonly BufferItem[];
  calendar: readonly CalendarScheduleEvent[];
  canvasId?: string;
  canvas: readonly CanvasImageItem[];
  cmf: CmfProject | null;
  open(scope: ModuleApiScope, target?: string): boolean | Promise<boolean>;
};
const capability = <T,>(operation: string, args?: object) => invoke<T>('desktop_harness_capability', { request: { operation, ...args } });
const label = (name: string | undefined, fallback: string) => name?.slice(0, 200) || fallback;
export const workbenchModuleApiLabels: Record<ModuleApiScope, string> = { canvas: '画布', drawer: '抽屉', notes: '便签', calendar: '日历与日程', cmf: 'CMF' };

function page<T extends { name: string }>(rows: readonly T[], { query, offset, limit }: ListOptions) {
  const keyword = query?.toLowerCase();
  const filtered = keyword ? rows.filter(row => row.name.toLowerCase().includes(keyword)) : rows;
  return { items: filtered.slice(offset, offset + limit), nextOffset: offset + limit < filtered.length ? offset + limit : null };
}

export async function executeWorkbenchModule(request: ModuleRequest, context: ModuleContext) {
  if (request.action === 'open') return { opened: await context.open(request.scope, request.args.target) };
  if (request.action === 'current') {
    if (request.scope === 'cmf') {
      const project = context.cmf;
      return project ? { name: label(project.name, 'CMF'), partCount: project.parts.length,
        materialCount: project.materials.length, viewCount: project.views.length } : null;
    }
    if (!context.canvasId) return null;
    return { id: context.canvasId, nodeCount: context.canvas.length, nodes: context.canvas.slice(0, 100).map(node => ({
      id: node.id, type: node.ai?.type ?? node.item.type, name: label(node.item.name, node.item.type),
    })) };
  }
  const options = request.args;
  switch (request.scope) {
    case 'canvas': return page((await listCanvases()).map(({ id, name, updatedAt }) => ({ id, name: label(name, '画布'), updatedAt })), options);
    case 'drawer': {
      const entry = ({ id, name, type, folderId }: BufferItem) => ({ id, name: label(name, type), type, folderId: folderId ?? null });
      if (context.storage === 'initializing') throw new Error('素材库正在加载。');
      if (context.storage === 'json') return page(context.assets.map(entry), options);
      const items = await listAssets({ library_id: DEFAULT_LIBRARY_ID, keyword: options.query, sort: 'newest', offset: options.offset, limit: options.limit + 1 });
      return { items: items.slice(0, options.limit).map(entry), nextOffset: items.length > options.limit ? options.offset + options.limit : null };
    }
    case 'notes': return page(readOpenFloatingNoteLabels().flatMap(id => {
      const note = readFloatingNoteSnapshot(id);
      return note ? [{ id, name: label(note.name, '便签'), type: note.type, mode: note.noteMode ?? 'text' }] : [];
    }), options);
    case 'calendar': return page(context.calendar.filter(({ dayKey }) => (!options.from || dayKey >= options.from)
      && (!options.to || dayKey <= options.to)).map(event => ({ id: event.id, name: label(event.title, '日程'),
      day: event.dayKey || null, startAt: event.schedule.startAt ?? null, done: Boolean(event.schedule.done), priority: event.schedule.priority ?? null,
    })), options);
    case 'cmf': return page((context.cmf?.materials ?? []).map(material => ({
      id: material.id, name: label(material.name, '材料'), color: material.color.slice(0, 120), hex: material.hex ?? null,
      material: material.material.slice(0, 120), finish: material.finish.slice(0, 120),
    })), options);
  }
}

export function useWorkbenchModuleApi(enabled: boolean, context: () => ModuleContext) {
  const latest = useRef(context);
  latest.current = context;
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const request = await capability<ModuleRequest | null>('plugin_workbench_claim');
        if (!request) return;
        let result: unknown;
        let error: string | undefined;
        try {
          if (!active) throw new Error('原生工作台已关闭。');
          result = await executeWorkbenchModule(request, latest.current());
        } catch (reason) { error = reason instanceof Error ? reason.message : '原生模块暂时不可用。'; }
        await capability('plugin_workbench_result', { callId: request.id, result, error });
      } catch { /* The plugin receives a timeout if the main runtime stops. */ }
      finally { if (active) timer = window.setTimeout(poll, 600); }
    };
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [enabled]);
}
