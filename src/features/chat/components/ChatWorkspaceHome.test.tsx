import { invoke } from '@tauri-apps/api/core';
import { Children, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProjectSearchHit, ProjectSearchPage } from '../tools/chatProjectSearch';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import { ChatWorkspaceHome } from './ChatWorkspaceHome';

// These workspace tests run in Node. Keep component state across explicit
// renders and invoke the real listing and form handlers with mocked IPC.
const hooks = vi.hoisted(() => ({ values: new Map<number, unknown>(), cursor: 0, effects: [] as (() => void)[] }));
vi.mock('react', async load => {
  const react = await load<typeof import('react')>();
  return {
    ...react,
    useState<T>(initial?: T) {
      const key = hooks.cursor++;
      if (!hooks.values.has(key)) hooks.values.set(key, initial);
      return [hooks.values.get(key), (value: T) => hooks.values.set(key, value)];
    },
    useRef<T>(initial: T) {
      const key = hooks.cursor++;
      if (!hooks.values.has(key)) hooks.values.set(key, { current: initial });
      return hooks.values.get(key);
    },
    useEffect(effect: () => void, deps: unknown[]) {
      const key = hooks.cursor++;
      const previous = hooks.values.get(key) as unknown[] | undefined;
      if (previous?.length === deps.length && deps.every((value, index) => Object.is(value, previous[index]))) return;
      hooks.values.set(key, deps);
      hooks.effects.push(effect);
    },
  };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./ChatHarnessWorkspaceActions', () => ({ ChatHarnessWorkspaceActions: () => null }));
vi.mock('./ChatWorkbenchTerminal', () => ({ ChatWorkbenchTerminal: () => null }));
vi.mock('./ChatGeneratedFileCard', () => ({ ChatGeneratedFileCard: () => null }));

type HomeProps = ComponentProps<typeof ChatWorkspaceHome>;
type EntryProps = {
  children?: ReactNode; title?: string; 'aria-label'?: string;
  onClick?: () => void; onChange?: (event: { currentTarget: { value: string } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
};

const call = vi.mocked(invoke);
const onPreviewDocument = vi.fn();
const onPreviewPage = vi.fn();
const onOpenCode = vi.fn();
const noop = () => undefined;
const defaults: HomeProps = {
  conversationId: 'chat-a', projectPath: 'E:\\project', permission: 'read_only', planning: true,
  initialQuery: '', onChooseProject: noop, onCreateSession: async () => 'chat-a', onReferenceFile: noop,
  onOpenUrl: noop, onOpenCode, onPreviewPage, onPreviewDocument, bookmarks: { items: [], add: () => true, remove: noop },
};

function entries(node: ReactNode): ReactElement<EntryProps>[] {
  return Children.toArray(node).flatMap(child =>
    isValidElement<EntryProps>(child) ? [child, ...entries(child.props.children)] : []);
}

function render(props: Partial<HomeProps> = {}) {
  hooks.cursor = 0;
  const element = ChatWorkspaceHome({ ...defaults, ...props }) as ReactElement<HomeProps, (props: HomeProps) => ReactNode>;
  const nodes = entries(element.type(element.props));
  hooks.effects.splice(0).forEach(effect => effect());
  return nodes;
}

function button(nodes: ReactElement<EntryProps>[], label: string) {
  const found = nodes.find(node => node.type === 'button' && (
    node.props.title === label || node.props['aria-label'] === label
    || Children.toArray(node.props.children).includes(label)
  ));
  if (!found?.props.onClick) throw new Error(`Missing workspace button: ${label}`);
  found.props.onClick();
}

function listing(...matches: ProjectSearchHit[]): ProjectSearchPage {
  return { matches, truncated: false, stoppedBy: null, stats: { entries: matches.length, files: matches.length, bytes: 0, skipped: 0 } };
}

const file = (path: string, line?: number): ProjectSearchHit => ({ type: 'file', path, line });
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const requests = () => call.mock.calls.map(([, payload]) => (payload as { request: unknown }).request);

beforeEach(() => {
  hooks.values.clear();
  hooks.effects.length = 0;
  vi.clearAllMocks();
  call.mockReset();
});

it('opens project documents from a browsed folder without requesting their contents as text', async () => {
  call.mockResolvedValueOnce(listing({ type: 'directory', path: 'docs' }));
  call.mockResolvedValueOnce(listing(file('docs/Review.PDF'), file('docs/Plan.docx'), file('docs/notes.markdown')));
  render();
  await settle();
  button(render(), 'docs');
  render();
  await settle();

  const files = render();
  for (const name of ['Review.PDF', 'Plan.docx', 'notes.markdown']) button(files, `docs/${name}`);
  expect(onPreviewDocument.mock.calls).toEqual(['Review.PDF', 'Plan.docx', 'notes.markdown'].map(name => [
    { kind: 'project', path: `docs/${name}`, name },
  ]));
  expect(requests()).toEqual([
    { operation: 'project_search', mode: 'list', path: '.' },
    { operation: 'project_search', mode: 'list', path: 'docs' },
  ]);
});

it('routes search results and a typed project path to the same preview callback', async () => {
  const props = { initialQuery: 'notes' };
  call.mockResolvedValueOnce(listing()).mockResolvedValueOnce(listing({ ...file('docs/notes.md', 2), preview: 'notes' }));
  render(props);
  await settle();
  render(props).find(node => node.type === 'select')!.props.onChange!({ currentTarget: { value: 'text' } });
  render(props).find(node => node.type === 'form')!.props.onSubmit!({ preventDefault: noop });
  await settle();
  button(render(props), 'notes');
  expect(onPreviewDocument).toHaveBeenLastCalledWith({ kind: 'project', path: 'docs/notes.md', name: 'notes.md' });

  render(props).find(node => node.type === 'select')!.props.onChange!({ currentTarget: { value: 'open' } });
  render(props).find(node => node.type === 'input')!.props.onChange!({ currentTarget: { value: 'docs\\guide.docx' } });
  render(props).find(node => node.type === 'form')!.props.onSubmit!({ preventDefault: noop });
  expect(onPreviewDocument).toHaveBeenLastCalledWith({ kind: 'project', path: 'docs\\guide.docx', name: 'guide.docx' });
  expect(requests()).toEqual([
    { operation: 'project_search', mode: 'list', path: '.' },
    { operation: 'project_search', mode: 'text', query: 'notes', path: '.' },
  ]);
});

it('keeps the existing project HTML and code inspection actions', async () => {
  const page = { path: 'index.html', content: '<h1>Fixture</h1>', truncated: false };
  const code = { path: 'main.ts', content: 'export {};', truncated: false };
  call.mockResolvedValueOnce(listing(file(page.path), file(code.path))).mockResolvedValueOnce(page).mockResolvedValueOnce(code);
  render();
  await settle();
  button(render(), page.path);
  await settle();
  button(render(), '预览网页');
  expect(onPreviewPage).toHaveBeenCalledWith(expect.objectContaining({ name: page.path, source: page.content }));
  button(render(), '文件列表');
  button(render(), code.path);
  await settle();
  button(render(), '打开代码');
  expect(onOpenCode).toHaveBeenCalledExactlyOnceWith(code);
  expect(onPreviewDocument).not.toHaveBeenCalled();
});

it('keeps Markdown text inspection for callers without preview support and avoids binary reads', async () => {
  const props = { onPreviewDocument: undefined };
  call.mockResolvedValueOnce(listing(file('review.pdf'), file('notes.md')));
  call.mockResolvedValueOnce({ path: 'notes.md', content: '# Notes', truncated: false });
  render(props);
  await settle();
  button(render(props), 'review.pdf');
  expect(requests()).toHaveLength(1);
  button(render(props), 'notes.md');
  await settle();
  button(render(props), '打开代码');
  expect(onOpenCode).toHaveBeenCalledWith({ path: 'notes.md', content: '# Notes', truncated: false });
});

it('discards a pending code read when the user opens a document preview', async () => {
  let completeRead!: (file: { path: string; content: string; truncated: boolean }) => void;
  const pending = new Promise(resolve => { completeRead = resolve; });
  call.mockResolvedValueOnce(listing(file('main.ts'), file('notes.md'))).mockReturnValueOnce(pending);
  render();
  await settle();
  button(render(), 'main.ts');
  button(render(), 'notes.md');
  completeRead({ path: 'main.ts', content: 'export {};', truncated: false });
  await settle();
  expect(onPreviewDocument).toHaveBeenCalledWith({ kind: 'project', path: 'notes.md', name: 'notes.md' });
  expect(render().some(node => node.type === 'pre')).toBe(false);
});

it('keeps the standalone webpage and code picker on its existing paths', async () => {
  const props = { projectPath: '' };
  const page = { path: 'E:\\site.html', content: '<h1>Fixture</h1>', truncated: false };
  const code = { path: 'E:\\test.ts', content: 'export {};', truncated: false };
  call.mockResolvedValueOnce(page).mockResolvedValueOnce(code);
  button(render(props), '打开网页或代码文件');
  await settle();
  button(render(props), '打开网页或代码文件');
  await settle();
  expect(call.mock.calls).toEqual([['workbench_pick_preview_file'], ['workbench_pick_preview_file']]);
  expect(onPreviewPage).toHaveBeenCalledWith(expect.objectContaining({ name: page.path, source: page.content }));
  expect(onOpenCode).toHaveBeenCalledExactlyOnceWith(code);
  expect(onPreviewDocument).not.toHaveBeenCalled();
});

it('keeps generated presentations in the existing file card', async () => {
  const presentation = { id: 'slides', name: '新演示文稿.pptx', path: 'generated/slides.pptx', format: 'pptx' };
  call.mockResolvedValueOnce(listing()).mockResolvedValueOnce({ files: [presentation] });
  render();
  await settle();
  button(render(), '新建演示文稿');
  await settle();
  expect(render().find(node => node.type === ChatGeneratedFileCard)?.props).toEqual({ file: presentation, conversationId: 'chat-a' });
  expect(onPreviewDocument).not.toHaveBeenCalled();
});
