import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef } from 'react';
import { getAssetById, listAssets } from '../../services/assetsApi';
import { DEFAULT_LIBRARY_ID, DEFAULT_PROJECT_ID, getCanvas, listCanvases } from '../../services/canvasApi';
import type { BufferItem } from '../../types';
import type { CanvasImageItem } from '../canvasModel';
import type { CalendarScheduleEvent } from '../calendarModel';
import type { CmfProject } from '../cmf/cmfProject';
import { readFloatingNoteSnapshot, readOpenFloatingNoteLabels } from '../floatingNotes';
import { builtinModuleApiScopes, type BuiltinModuleApiScope, type ModuleApiScope } from './drawerNativeExtensions';

type ListOptions = { limit: number; offset: number; query?: string; from?: string; to?: string };
type ModuleRequest = { id: string; scope: BuiltinModuleApiScope } & (
  { action: 'list'; args: ListOptions } | { action: 'open'; args: { target?: string } } | { action: 'get'; args: { id: string } } | { action: 'current' });
type ModuleContext = {
  storage: 'sqlite' | 'json' | 'initializing';
  assets: readonly BufferItem[];
  calendar: readonly CalendarScheduleEvent[];
  canvasId?: string;
  canvas: readonly CanvasImageItem[];
  cmf: CmfProject | null;
  open(scope: BuiltinModuleApiScope, target?: string): boolean | Promise<boolean>;
};
export const nativeCapability = <T,>(operation: string, args?: object, conversationId?: string) =>
  invoke<T>('desktop_harness_capability', { conversationId, request: { operation, ...args } });
const label = (name: string | undefined, fallback: string) => name?.slice(0, 200) || fallback;
export const workbenchModuleApiLabels: Record<ModuleApiScope, string> = {
  canvas: '画布', drawer: '抽屉', notes: '便签', calendar: '日历与日程', cmf: 'CMF',
  sessions: '会话与聊天记录', workspaces: '工作区与项目', workspaceFiles: '读取工作区文件',
  settings: '外观与权限状态', jobs: '自动化任务', terminal: '执行终端命令',
  tools: '工具与 MCP 状态', models: '模型', ui: '主窗口导航',
};
export const workbenchModuleGrantDetails: Partial<Record<ModuleApiScope, string>> = {
  notes: '打开便签，并读取当前便签的文字和日程。',
  sessions: '读取聊天记录、创建和管理会话、发送消息以及停止回复。发送消息会使用你的模型额度。',
  workspaces: '读取项目列表和工作区状态，为会话关联或解除已有项目。',
  workspaceFiles: '读取和搜索所选项目里的文件。',
  settings: '读取外观和会话权限状态、应用原生主题以及调整工作区模块顺序。',
  jobs: '查看、启动、暂停和恢复自动化任务。运行任务可能使用你的模型额度。',
  terminal: '通过会话现有的执行权限运行命令，并读取和控制终端。',
  tools: '查看已配置的 MCP 工具和服务器状态。',
  models: '查看可用模型，以及切换会话使用的模型。',
  ui: '在主窗口中切换到插件请求的原生页面。',
};
const assetEntry = ({ id, name, type, folderId }: BufferItem) => ({ id, name: label(name, type), type, folderId: folderId ?? null });
const calendarEntry = (event: CalendarScheduleEvent) => ({
  id: event.id, name: label(event.title, '日程'), day: event.dayKey || null, startAt: event.schedule.startAt ?? null,
  done: Boolean(event.schedule.done), priority: event.schedule.priority ?? null,
});

function page<T extends { name: string }>(rows: readonly T[], { query, offset, limit }: ListOptions) {
  const keyword = query?.toLowerCase();
  const filtered = keyword ? rows.filter(row => row.name.toLowerCase().includes(keyword)) : rows;
  return { items: filtered.slice(offset, offset + limit), nextOffset: offset + limit < filtered.length ? offset + limit : null };
}

export async function executeWorkbenchModule(request: ModuleRequest, context: ModuleContext) {
  if (request.action === 'open') return { opened: await context.open(request.scope, request.args.target) };
  if (request.action === 'get') {
    const { id } = request.args;
    switch (request.scope) {
      case 'canvas': {
        const row = await getCanvas(id);
        if (!row || row.deletedAt || row.projectId !== DEFAULT_PROJECT_ID || row.libraryId !== DEFAULT_LIBRARY_ID) return null;
        return { id: row.id, name: row.name, description: row.description?.slice(0, 1000), updatedAt: row.updatedAt };
      }
      case 'drawer': {
        if (context.storage === 'initializing') throw new Error('素材库正在加载。');
        const item = context.storage === 'sqlite' ? await getAssetById(id) : context.assets.find(asset => asset.id === id);
        return item ? assetEntry(item) : null;
      }
      case 'notes': {
        if (!readOpenFloatingNoteLabels().includes(id)) return null;
        const note = readFloatingNoteSnapshot(id);
        return note ? { id, name: label(note.name, '便签'), mode: note.noteMode ?? 'text', content: note.content?.slice(0, 8000),
          schedules: note.scheduleItems?.slice(0, 40).map(item => ({ id: item.id, text: item.text.slice(0, 240), done: item.done, startAt: item.startAt })) } : null;
      }
      case 'calendar': {
        const event = context.calendar.find(item => item.id === id);
        return event ? calendarEntry(event) : null;
      }
      case 'cmf': {
        const material = context.cmf?.materials.find(item => item.id === id);
        return material ? { ...material } : null;
      }
    }
    return null;
  }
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
      if (context.storage === 'initializing') throw new Error('素材库正在加载。');
      if (context.storage === 'json') return page(context.assets.map(assetEntry), options);
      const items = await listAssets({ library_id: DEFAULT_LIBRARY_ID, keyword: options.query, sort: 'newest', offset: options.offset, limit: options.limit + 1 });
      return { items: items.slice(0, options.limit).map(assetEntry), nextOffset: items.length > options.limit ? options.offset + options.limit : null };
    }
    case 'notes': return page(readOpenFloatingNoteLabels().flatMap(id => {
      const note = readFloatingNoteSnapshot(id);
      return note ? [{ id, name: label(note.name, '便签'), type: note.type, mode: note.noteMode ?? 'text' }] : [];
    }), options);
    case 'calendar': return page(context.calendar.filter(({ dayKey }) => (!options.from || dayKey >= options.from)
      && (!options.to || dayKey <= options.to)).map(calendarEntry), options);
    case 'cmf': return page((context.cmf?.materials ?? []).map(material => ({
      id: material.id, name: label(material.name, '材料'), color: material.color.slice(0, 120), hex: material.hex ?? null,
      material: material.material.slice(0, 120), finish: material.finish.slice(0, 120),
    })), options);
  }
}

export function useWorkbenchModuleApi(enabled: boolean, context: () => ModuleContext) {
  useWorkbenchRequests<ModuleRequest>(enabled, builtinModuleApiScopes, request => executeWorkbenchModule(request, context()));
}

export type NativeModuleRequest<Scope extends ModuleApiScope> = {
  id: string; scope: Scope; action: string; args: Record<string, unknown>;
};

export function useWorkbenchRequests<Request extends { id: string }>(
  enabled: boolean, scopes: readonly ModuleApiScope[], execute: (request: Request) => unknown,
) {
  const latest = useRef(execute);
  latest.current = execute;
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const request = await nativeCapability<Request | null>('plugin_workbench_claim', { scopes });
        if (!request) return;
        let result: unknown;
        let error: string | undefined;
        try {
          if (!active) throw new Error('原生工作台已关闭。');
          result = await latest.current(request);
        } catch (reason) { error = reason instanceof Error ? reason.message : '原生模块暂时不可用。'; }
        await nativeCapability('plugin_workbench_result', { callId: request.id, result, error });
      } catch { /* The plugin receives a timeout if the main runtime stops. */ }
      finally { if (active) timer = window.setTimeout(poll, 600); }
    };
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [enabled, scopes]);
}
