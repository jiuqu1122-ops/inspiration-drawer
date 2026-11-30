import { applyDrawerTheme, parseDrawerTheme, setDrawerVisualStyle, useDrawerVisualStyle } from './drawerVisualStyle';
import { actOnAutomation, listAutomation } from './drawerAutomation';
import { shellModuleApiScopes } from './drawerNativeExtensions';
import { nativeCapability, useWorkbenchRequests, type NativeModuleRequest } from './workbenchModuleApi';
import type { WorkbenchPage } from './components/WorkbenchRail';
import type { ModuleLayout } from './workbenchModulePreferences';
import { readWorkspacePreferences, resolveWorkspacePermission } from '../chat/runtime/chatWorkspace';

type Request = NativeModuleRequest<typeof shellModuleApiScopes[number]>;
type ServerState = { name: string; configured: boolean; status: { state: string; toolCount?: number } };
type ToolSchema = { name: string; description?: string };

type Shell = { page: WorkbenchPage; open: (page: WorkbenchPage) => boolean; layout: ModuleLayout; updateLayout: (layout: ModuleLayout) => void };

export function useNativeWorkbenchPluginApi(enabled: boolean, { page, open, layout, updateLayout }: Shell) {
  const appearance = useDrawerVisualStyle();
  useWorkbenchRequests<Request>(enabled, shellModuleApiScopes, async ({ scope, action, args }) => {
    switch (scope) {
      case 'ui':
        if (action === 'current') return { page };
        if (action === 'open') return { opened: open(args.page as WorkbenchPage) };
        break;
      case 'settings':
        if (action === 'getAppearance') return {
          activeId: appearance.activeId,
          activeTheme: appearance.activeTheme ?? null,
          themes: appearance.themes.map(({ id, name }) => ({ id, name })),
        };
        if (action === 'selectTheme') {
          const id = args.id as string;
          if (id && !appearance.themes.some(theme => theme.id === id)) throw new Error('找不到这个主题。');
          setDrawerVisualStyle(id);
          return { id };
        }
        if (action === 'applyTheme') return applyDrawerTheme(parseDrawerTheme(args.theme));
        if (action === 'getModuleLayout') return layout;
        if (action === 'setModuleOrder') {
          const order = args.order as ModuleLayout['order'];
          updateLayout({ ...layout, order });
          return { order };
        }
        if (action === 'getPermission') {
          const id = args.id as string | undefined;
          if (!id) throw new Error('请提供要查询的会话编号。');
          return resolveWorkspacePermission(id, readWorkspacePreferences(id).planning);
        }
        break;
      case 'jobs': {
        const { tasks, runs } = await listAutomation();
        if (action === 'list') return {
          tasks: tasks.slice(0, 200).map(({ id, spec, status, nextAt }) => ({ id, title: spec.title, kind: spec.kind, status, nextAt })),
          runs: runs.slice(0, 200),
        };
        const task = tasks.find(item => item.id === args.id);
        if (!task) throw new Error('找不到这个自动化任务。');
        if (action === 'run' || action === 'pause' || action === 'resume') {
          const updated = await actOnAutomation(task, action);
          return { id: task.id, status: updated.tasks.find(item => item.id === task.id)?.status ?? null };
        }
        break;
      }
      case 'tools':
        if (action === 'list') {
          const tools = await nativeCapability<ToolSchema[]>('mcp_catalog_tools');
          return tools.slice(0, 200).map(({ name, description }) => ({ name, description: description?.slice(0, 240) }));
        }
        if (action === 'listMcpServers') {
          const servers = await nativeCapability<ServerState[]>('mcp_list');
          return servers.slice(0, 200).map(({ name, configured, status }) => ({ name, configured, state: status.state, toolCount: status.toolCount }));
        }
        break;
    }
    throw new Error('此原生操作不可用。');
  });
}
