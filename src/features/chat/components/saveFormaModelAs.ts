import { invoke } from '@tauri-apps/api/core';
import { saveResultAs as save } from '../../settings/saveResultAs';
import type { ChatGeneratedFile } from '../model/chatTypes';

export const formaExportFormats = [
  { name: 'GLB', extensions: ['glb'] },
  { name: 'STEP', extensions: ['step', 'stp'] },
  { name: 'STL', extensions: ['stl'] },
  { name: 'OBJ', extensions: ['obj'] },
  { name: '3MF', extensions: ['3mf'] },
  { name: 'Blender', extensions: ['blend'] },
  { name: 'SVG 工程图', extensions: ['svg'] },
  { name: 'PNG', extensions: ['png'] },
  { name: 'Forma 源码', extensions: ['forma'] },
] as const;
export type FormaExportFormat = typeof formaExportFormats[number];

type FormaRevision = { conversationId: string; modelId: string; revision: number };

export function formaExportRevision(file: ChatGeneratedFile, conversationId?: string): FormaRevision | undefined {
  if (!conversationId?.trim() || !file.modelId?.trim()) return;
  const revision = typeof file.revision === 'string' && /^\d+$/.test(file.revision) ? Number(file.revision) : file.revision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1 || revision > 0xffffffff) return;
  return { conversationId, modelId: file.modelId, revision };
}

export async function saveFormaModelAs(target: FormaRevision, fileName: string, format: FormaExportFormat) {
  const name = (fileName.split(/[\\/]/).pop() || '').replace(/\.glb$/i, '').replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '') || '模型';
  const extensions: string[] = [...format.extensions];
  const destinationPath = await save({
    defaultPath: name + '.' + extensions[0],
    filters: [{ name: format.name, extensions }],
  });
  if (destinationPath === null) return null;
  const leaf = destinationPath.split(/[\\/]/).pop() || '';
  const dot = leaf.lastIndexOf('.');
  if (dot < 1 || !extensions.includes(leaf.slice(dot + 1).toLowerCase())) {
    throw new Error(`保存 ${format.name} 时，文件扩展名须为 ${extensions.map(ext => '.' + ext).join(' 或 ')}。`);
  }
  return invoke<string>('chat_export_forma_model', { ...target, destinationPath });
}
