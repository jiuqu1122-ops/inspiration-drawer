import { RHINO_MODELING_SKILL_RESOURCE_PATHS, RHINO_MODELING_SKILL_RESOURCE_TOOL } from './rhinoProductModelingKnowledge';

/** Versioned contract shared by the desktop Chat and the Rhino Beta host. */
export const RHINO_PROTOCOL = 1;
export const RHINO_PLUGIN_SUBD_BUILD_TOOL = 'rhino_native_drawer_subd_build';
export const RHINO_PLUGIN_SUBD_INSPECT_TOOL = 'rhino_native_drawer_subd_inspect';
const activeRuns = new Set<string>();
export const isRhinoCanvasLocked = () => activeRuns.size > 0;
export function lockRhinoCanvas(requestId: string) {
  activeRuns.add(requestId);
  return () => { activeRuns.delete(requestId); };
}
export type RhinoConnection = { protocol: number; url: string; token: string; instanceId: string };
export type RhinoNativeTool = {
  transport?: 'official-mcp';
  targetMode?: 'draft' | 'live';
  name: string;
  rawName?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  destructive: boolean;
  workflowPhase?: string;
};
export type RhinoNativeBinding = { tools: RhinoNativeTool[]; discoveryIssue?: string };
export type RhinoBinding = { connection: RhinoConnection; documentId: number; canvasId: string; native?: RhinoNativeBinding };

const nativeToolsByConversation = new Map<string, Map<string, RhinoNativeTool>>();
export function registerRhinoNativeTools(conversationId: string, tools: RhinoNativeTool[]) {
  nativeToolsByConversation.set(conversationId, new Map(tools.map(tool => [tool.name, tool])));
}
export function getRhinoNativeTools(conversationId: string) {
  return [...(nativeToolsByConversation.get(conversationId)?.values() || [])];
}
export function getRhinoNativeTool(name: string, conversationId: string) {
  return nativeToolsByConversation.get(conversationId)?.get(name);
}
export function isRhinoNativeTool(name: string, conversationId: string) {
  return nativeToolsByConversation.get(conversationId)?.has(name) === true;
}
export type RhinoCommand = {
  id: string;
  kind: 'send' | 'stop' | 'new' | 'select' | 'delete' | 'model' | 'image-model' | 'image-aspect-ratio' | 'image-resolution' | 'image-quality' | 'mask-mode' | 'approve-tool' | 'preview-image' | 'open-model' | 'save-model';
  conversationId?: string;
  content?: string;
  value?: string;
  maskLayer?: string;
  modelingTarget?: 'draft' | 'current';
  includeViewport?: boolean;
  includeCanvasSelection?: boolean;
  canvasReferenceIds?: string[];
  localImages?: Array<{ name: string; dataUrl: string }>;
  toolCallId?: string;
  approved?: boolean;
  messageId?: string;
  imageIndex?: number;
  fileId?: string;
  documentId: number;
};

export function validateRhinoConnection(value: unknown): RhinoConnection {
  const data = value as Partial<RhinoConnection> | null;
  if (!data || data.protocol !== RHINO_PROTOCOL || typeof data.url !== 'string'
    || typeof data.token !== 'string' || !/^[a-f0-9]{64}$/.test(data.token)
    || typeof data.instanceId !== 'string' || !/^[a-f0-9]{32}$/.test(data.instanceId)) {
    throw new Error('Rhino Beta 连接信息无效');
  }
  const url = new URL(data.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Rhino Beta 只允许连接本机回环地址');
  }
  return data as RhinoConnection;
}

export const RHINO_REFERENCE_REVIEW_TOOL = 'rhino_review_viewport';

export const RHINO_READ_TOOLS = [
  [RHINO_REFERENCE_REVIEW_TOOL, 'Capture the visible assembly in the bound Rhino document for reference comparison. Fits the full model for the observation and restores the view.'],
  ['rhino_get_context', '读取本会话绑定的 Rhino 文档、相机和当前选择。'],
  ['rhino_list_objects', '查询绑定文档的对象 ID、图层、名称和类型，可按图层过滤。'],
  ['rhino_list_layers', '查询绑定文档的图层路径、可见性与对象数。'],
  ['rhino_list_parts', '读取当前选中对象的稳定分件 ID、有效简单材质、面级材质、图层和块实例变换。返回真实模型数据，不包含可见区遮罩；对父级材质继承仅报告 RhinoCommon 可验证的值。'],
  [RHINO_MODELING_SKILL_RESOURCE_TOOL, '读取内置 Rhino 产品建模 Skill 的固定 Markdown 参考资料；仅本地只读，不访问任意路径、不修改模型、不执行脚本。'],
] as const;

export const isRhinoReadTool = (name: string) => RHINO_READ_TOOLS.some(([id]) => id === name);
const readTools = (live: boolean) => RHINO_READ_TOOLS.map(([name, description]) => ({
  type: 'function' as const,
  function: {
    name, description,
    parameters: {
      type: 'object',
      properties: name === 'rhino_list_objects'
        ? { layer: { type: 'string', description: '可选的完整图层路径' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }
        : name === 'rhino_list_parts' ? { limit: { type: 'integer', minimum: 1, maximum: 200, description: '分件上限' } }
          : live && name === RHINO_REFERENCE_REVIEW_TOOL ? {detailObjectId: {type: 'string', format: 'uuid', description: 'Optional visible object ID. Include a close-up of this part after the full assembly view.'}}
          : name === RHINO_MODELING_SKILL_RESOURCE_TOOL ? { resourcePath: { type: 'string', enum: RHINO_MODELING_SKILL_RESOURCE_PATHS } } : {},
      ...(name === RHINO_MODELING_SKILL_RESOURCE_TOOL ? { required: ['resourcePath'] } : {}),
      additionalProperties: false,
    },
  },
}));
export const rhinoToolDefinitions = readTools(false);
export const liveRhinoToolDefinitions = readTools(true);

/** Pins the original target. A late tool/result must never use a newly selected canvas. */
export function assertRhinoCanvas(binding: RhinoBinding, canvasId: string) {
  if (binding.canvasId !== canvasId) throw new Error('画布已切换。为避免写入错误画布，本轮操作已暂停；请返回原画布继续。');
}

export class RhinoCommandLedger {
  private ids = new Set<string>();
  claim(id: string) {
    if (!/^[a-zA-Z0-9-]{8,100}$/.test(id) || this.ids.has(id)) return false;
    this.ids.add(id);
    return true;
  }
}
