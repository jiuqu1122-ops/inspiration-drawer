import { invoke } from '@tauri-apps/api/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatWorkspaceHome } from '../components/ChatWorkspaceHome';
import { projectSearch } from './chatProjectSearch';

vi.mock('@tauri-apps/api/core', async original => ({ ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn() }));
vi.mock('../components/ChatWorkbenchTerminal', () => ({ ChatWorkbenchTerminal: () => null })); // unrelated browser-only xterm import
const call = vi.mocked(invoke);
const page = { matches: [], truncated: false, stoppedBy: null, stats: { entries: 0, files: 0, bytes: 0, skipped: 0 } };
const noop = () => undefined;
function renderHome(projectPath: string) {
  return renderToStaticMarkup(<ChatWorkspaceHome conversationId="A" projectPath={projectPath} initialQuery="example.com"
    planning permission="read_only" onChooseProject={noop} onCreateSession={async () => 'A'} onPreviewPage={noop}
    onReferenceFile={noop} onOpenUrl={noop} onOpenCode={noop} bookmarks={{ items: [], add: () => true, remove: noop }} />);
}

beforeEach(() => { call.mockReset(); });
describe('workspace project search entry', () => {
  it('exposes file and content searches in read-only planning mode, separate from navigation', () => {
    const html = renderHome('D:\\bound');
    expect(html).toContain('aria-label="项目查找方式"'); expect(html).toContain('>文件名</option>');
    expect(html).toContain('>文件内容</option>'); expect(html).toContain('>路径或网址</option>');
    expect(html).toContain('aria-label="搜索当前目录及子目录"'); expect(html).not.toContain('打开网页或代码文件');
    expect(renderHome('')).not.toContain('项目查找方式'); expect(renderHome('')).toContain('选择项目文件夹');
  });
  it('sends verbatim literals and explicitly selects wire fields, never forwarding a UI root', async () => {
    call.mockResolvedValue(page);
    const input = { mode: 'text' as const, query: ' example.org .* ', path: 'src', root: 'other', cwd: 'other' };
    await expect(projectSearch('A', input)).resolves.toEqual(page);
    expect(call.mock.calls).toEqual([['desktop_harness_capability', { conversationId: 'A',
      request: { operation: 'project_search', mode: 'text', query: input.query, path: 'src' } }]]);
  });
  it('lists, finds filenames and opens results through the same read-only capability', async () => {
    call.mockResolvedValueOnce(page).mockResolvedValueOnce(page).mockResolvedValueOnce({ path: 'a/b.ts', truncated: true, content: 'export' });
    await projectSearch('B', { mode: 'list' }); await projectSearch('B', { mode: 'files', query: 'b.ts' });
    await expect(projectSearch('B', { mode: 'read', path: 'a/b.ts' })).resolves.toMatchObject({ content: 'export', truncated: true });
    expect(call.mock.calls).toEqual([
      ['desktop_harness_capability', { conversationId: 'B', request: { operation: 'project_search', mode: 'list', path: '.' } }],
      ['desktop_harness_capability', { conversationId: 'B', request: { operation: 'project_search', mode: 'files', path: '.', query: 'b.ts' } }],
      ['desktop_harness_capability', { conversationId: 'B', request: { operation: 'project_search', mode: 'read', path: 'a/b.ts' } }],
    ]);
  });
  it('fails closed on missing sessions, unknown modes and native errors without falling back', async () => {
    await expect(projectSearch(' ', { mode: 'list' })).rejects.toThrow();
    await expect(projectSearch('A', { mode: 'unknown' as 'list' })).rejects.toThrow(); expect(call).not.toHaveBeenCalled();
    call.mockRejectedValueOnce(new Error('binding unavailable'));
    await expect(projectSearch('A', { mode: 'read', path: 'file' })).rejects.toThrow('binding unavailable'); expect(call).toHaveBeenCalledTimes(1);
  });
});
