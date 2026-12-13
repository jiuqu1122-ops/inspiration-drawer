/** Private Native/Node protocol; router paths and targets are never model arguments. */
export interface RhinoOfficialTarget {
  transport: 'official-mcp';
  slotId: string;
  pid: number;
  port: number;
  processToken: string;
  documentId: number;
  owned: boolean;
  version: string;
}
export interface RhinoOfficialIdentity { pid: number; processToken: string; processStartTimeUtcTicks: string; documentId: number; objectCount: number; documentName: string; documentPath: string }
export interface RhinoOfficialTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  [key: string]: unknown;
}
export interface RhinoNativeMcpRequest {
  operation: 'rhino_native_mcp';
  conversationId: string;
  sessionKey: string;
  action: 'create' | 'catalog' | 'listSlots' | 'spawnDraft' | 'bindTarget' | 'identity' | 'call' | 'checkpoint' | 'exportModel' | 'closeOwned' | 'dispose';
  operationId?: string;
  mode?: 'draft' | 'live';
  routerPath?: string;
  rhinoExePath?: string;
  home?: string;
  workingDirectory?: string;
  version?: string;
  target?: RhinoOfficialTarget;
  originSpawn?: Record<string, unknown>;
  name?: string;
  args?: Record<string, unknown>;
}
export interface RhinoNativeMcpResponse {
  sessionKey: string;
  outcome: 'completed' | 'rejected' | 'unknown';
  operationId?: string;
  target?: RhinoOfficialTarget;
  identity?: RhinoOfficialIdentity;
  tools?: RhinoOfficialTool[];
  result?: Record<string, unknown>;
  toolOutcome?: 'completed';
  resultOmitted?: boolean;
  resultHash?: string;
  resultBytes?: number;
  checkpoint?: Record<string, unknown>;
  files?: Array<{ id: string; name: string; path: string; size: number; format: '3dm'; mimeType: 'model/vnd.rhino' }>;
  readback?: Record<string, unknown>;
  error?: { code: string; message: string };
  [key: string]: unknown;
}
