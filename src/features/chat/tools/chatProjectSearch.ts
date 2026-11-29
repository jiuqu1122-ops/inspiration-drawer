import { invoke } from '@tauri-apps/api/core';

export type ProjectSearchMode = 'files' | 'text';
type DirectoryRequest = { mode: 'list'; path?: string };
type SearchRequest = { mode: ProjectSearchMode; query: string; path?: string };
type ReadRequest = { mode: 'read'; path: string };
export type ProjectFilePreview = { path: string; content: string; truncated: boolean };
export type ProjectSearchHit = { path: string; type: 'directory' | 'file'; line?: number; preview?: string };
export type ProjectSearchPage = {
  matches: ProjectSearchHit[]; truncated: boolean; stoppedBy: 'entries' | 'files' | 'bytes' | 'results' | 'output' | null;
  stats: { entries: number; files: number; bytes: number; skipped: number };
};

// The webview supplies a conversation and project-relative selectors, never the
// trusted root. Construct the wire fields explicitly (don't spread UI input).
export function projectSearch(conversationId: string, input: ReadRequest): Promise<ProjectFilePreview>;
export function projectSearch(conversationId: string, input: DirectoryRequest | SearchRequest): Promise<ProjectSearchPage>;
export async function projectSearch(conversationId: string, input: DirectoryRequest | SearchRequest | ReadRequest) {
  if (!conversationId.trim()) throw new Error('请先选择项目会话');
  const { mode, path } = input;
  if (!['list', 'files', 'text', 'read'].includes(mode)) throw new Error('不支持的项目查找方式');
  return invoke<ProjectFilePreview | ProjectSearchPage>('desktop_harness_capability', {
    conversationId, request: { operation: 'project_search', mode, path: path ?? '.',
      ...(input.mode === 'text' || input.mode === 'files' ? { query: input.query } : {}) },
  });
}
