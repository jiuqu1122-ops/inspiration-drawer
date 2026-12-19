import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { parseDrawerExtension } from './drawer-extensions.mjs';

const outputFolder = 'dsh-plugins';
const packageName = /^[a-z0-9][a-z0-9-]{1,47}$/u;
function packageVersion(draft) {
  const previous = draft.panel?.revisionOf;
  if (!previous) return '0.1.0';
  const [major, minor, patch] = previous.split('.');
  return [major, minor, Number(patch)+1].join('.');
}
const preparedDrafts = new Map();
const validId = value => typeof value === 'string' && !!value.trim()
  && value.length <= 300 && !/[\u0000-\u001f\u007f]/u.test(value);
const hasText = (value, limit) => typeof value === 'string' && !!value.trim()
  && Buffer.byteLength(value) <= limit && !value.includes('\0');

function validateDraft(draft) {
  const drawer = parseDrawerExtension(draft?.drawer);
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)
    || Object.keys(draft).some(key => !['name', 'description', 'source', 'readme', 'panel', 'drawer'].includes(key))
    || typeof draft.name !== 'string' || !packageName.test(draft.name)
    || !hasText(draft.description, 900) || (draft.source !== undefined && !hasText(draft.source, 64_000))
    || (draft.source === undefined && ((draft.panel === undefined && !drawer?.entries.length && !drawer?.chatStatus && !drawer?.themeViews) || drawer?.observeTool || drawer?.reviewTool || drawer?.desktopChat))
    || (draft.readme !== undefined && !hasText(draft.readme, 8_000))) {
    throw new Error('插件草稿参数无效。请提供包名、用途和完整的工具或界面源码。');
  }
  const { panel } = draft;
  if (drawer?.desktopPet) throw new Error('桌宠需要从包含动画资源的插件包安装。');
  if (drawer?.workbenchModules?.some(row => !panel || row.panel !== 'drawer-authored-' + draft.name)) {
    throw new Error('工作区模块声明必须指向本插件的页面。');
  }
  if (panel !== undefined && (!panel || typeof panel !== 'object' || Array.isArray(panel)
    || Object.keys(panel).some(key => !['title','source','revisionOf'].includes(key))
    || (panel.revisionOf !== undefined && (typeof panel.revisionOf !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(panel.revisionOf)))
    || !hasText(panel.title, 180) || panel.title.length > 60
    || !hasText(panel.source, 128_000) || !/^function\s+Panel\s*\(/u.test(panel.source.trim()))) {
    throw new Error('插件界面需要标题和完整的 Panel 函数。');
  }
}

function syntaxIssue(section, diagnostic, message) {
  const line = /^(?:panel\.js|\[stdin\]):(\d+)$/m.exec(diagnostic)?.[1];
  const detail = /^SyntaxError: ([^\r\n]+)/m.exec(diagnostic)?.[1] || message;
  const rows = diagnostic.split(/\r?\n/);
  const caret = rows[2]?.indexOf('^') ?? -1;
  const excerpt = line && caret >= 0 ? rows[1]?.slice(Math.max(0, caret - 80), caret + 80) : undefined;
  return { section, ...(line && { line: Number(line) }), ...(excerpt && { column: caret + 1, excerpt }), message: detail.slice(0, 300) };
}

function checkSyntax(source) {
  // Parse the generated module as data. Do not import it, run its top-level code
  // or let the child inherit arbitrary Node preload options.
  const checked = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: source,
    timeout: 5_000,
    maxBuffer: 32_000,
    windowsHide: true,
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  });
  if (checked.error) throw new Error('暂时无法检查插件源码语法。');
  if (checked.status !== 0) return syntaxIssue('source', checked.stderr.toString(), '插件工具源码语法有误');
}

function archiveEntry(name, content) {
  const payload = Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512);
  const setOctal = (offset, length, value) =>
    header.write(value.toString(8).padStart(length - 1, '0'), offset, length - 1, 'ascii');
  header.write(`package/${name}`, 0, 100, 'ascii');
  setOctal(100, 8, 0o644); // mode
  setOctal(108, 8, 0); // uid
  setOctal(116, 8, 0); // gid
  setOctal(124, 12, payload.length);
  setOctal(136, 12, 0); // mtime for a reproducible archive
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // regular file
  header.write('ustar\0' + '00', 257, 'ascii');
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0'), 148, 'ascii');
  header[154] = 0;
  return [header, payload, Buffer.alloc((512 - payload.length % 512) % 512)];
}

const panelStyles = `
[data-drawer-authored-panel] {
  --drawer-panel-bg: var(--dsw-alias-bg-base, Canvas);
  --drawer-panel-workspace: var(--dsw-alias-bg-module-platform, Canvas);
  --drawer-panel-surface: var(--dsw-alias-bg-layer-2, Canvas);
  --drawer-panel-text: var(--dsw-alias-label-primary, CanvasText);
  --drawer-panel-muted: var(--dsw-alias-label-secondary, GrayText);
  --drawer-panel-border: var(--dsw-alias-border-l2, GrayText);
  --drawer-panel-hover: var(--dsw-alias-interactive-bg-hover, ButtonFace);
  --drawer-panel-action: var(--dsw-alias-button-primary-fill, ButtonText);
  --drawer-panel-on-action: var(--dsw-alias-label-primary-foreground, ButtonFace);
  --drawer-panel-focus: var(--dsw-alias-brand-primary-new-colorprimary-new-color, Highlight);
  --drawer-panel-radius: 7px;
  box-sizing: border-box;
  width: 100%; height: 100%; min-width: 0; overflow: auto;
  background: var(--drawer-panel-bg);
  color: var(--drawer-panel-text);
  font: 400 13px/1.5 var(--dsw-font-family, system-ui, sans-serif);
}
:where([data-drawer-authored-panel]) :where(input, select, textarea, button) { font: inherit; }
:where([data-drawer-authored-panel]) :where([data-drawer-control], [data-drawer-action]) {
  min-height: 34px; padding: 6px 10px;
  border: 1px solid var(--drawer-panel-border); border-radius: var(--drawer-panel-radius);
  background: var(--drawer-panel-surface); color: var(--drawer-panel-text);
}
:where([data-drawer-authored-panel]) :where([data-drawer-action]):enabled { cursor: pointer; }
:where([data-drawer-authored-panel]) :where([data-drawer-action="secondary"]):enabled:hover { background: var(--drawer-panel-hover); }
:where([data-drawer-authored-panel]) :where([data-drawer-action="primary"]) {
  background: var(--drawer-panel-action); color: var(--drawer-panel-on-action); font-weight: 600;
}
:where([data-drawer-authored-panel]) :where([data-drawer-action="primary"]):enabled:hover { opacity: .88; }
:where([data-drawer-authored-panel]) :where([data-drawer-action], [data-drawer-control]):disabled { opacity: .5; }
:where([data-drawer-authored-panel]) :where([data-drawer-action], [data-drawer-control]):focus-visible {
  outline: 2px solid var(--drawer-panel-focus); outline-offset: 2px;
}
`;

// A declaration may legally be followed by a semicolon. The bundle embeds it as an expression.
function panelExpression(source) {
  return source.replace(/;\s*$/u, '');
}

function createPanelClient(draft) {
  const id = JSON.stringify('drawer-authored-' + draft.name);
  const title = JSON.stringify(draft.panel.title.trim());
  return `window.__ModuleLoader__.load({
  id: ${JSON.stringify(draft.name)},
  factory(require) {
    const React = require('react');
    class PanelBoundary extends React.Component {
      state = { error: null };
      static getDerivedStateFromError(error) {
        return { error: String(error?.message || error || '未知界面错误').slice(0, 500) };
      }
      render() {
        if (!this.state.error) return this.props.children;
        return React.createElement('div', { role: 'alert' },
          React.createElement('p', null, '插件界面未能完成本次操作。' + this.state.error),
          React.createElement('button', { type: 'button', 'data-drawer-action': 'secondary',
            onClick: () => this.setState({ error: null }) }, '重新打开面板'));
      }
    }
    const Panel = (
${panelExpression(draft.panel.source)}
    );
    return {
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        const openChatDraft = prompt => {
          if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12_000) return false;
          ctx.uiWorkspace.startSession(undefined, { prompt, whenDraftExists: 'replace' });
          return true;
        };
        const view = () => React.createElement('div', { 'data-drawer-authored-panel': '' },
          React.createElement('style', null, ${JSON.stringify(panelStyles)}),
          React.createElement(PanelBoundary, null, React.createElement(Panel, { React, openChatDraft })));
        const icon = () => React.createElement('span', { 'aria-hidden': true }, '◇');
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: ${id}, label: ${title},
        }, icon));
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: ${id} }, view));
      },
    };
  },
});
`;
}

function createArchive(draft, version) {
  const manifest = {
    name: draft.name, version, description: draft.description.trim(), type: 'module', main: './index.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  };
  if (draft.drawer) manifest.dsh.drawer = parseDrawerExtension(draft.drawer);
  if (draft.panel) {
    manifest.exports = { '.': './index.mjs', './client': './client.js' };
    manifest.dsh.client = {
      platform: 'web', immediately: true,
      inject: ['@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-workspace'],
    };
  }
  // The host owns the manifest and patch. Bundles can only insert their own entry.
  const patch = [{ insert: [{ id: `drawer-authored-${draft.name}`, name: draft.name }] }];
  const readme = [
    `# ${draft.name}`, draft.description.trim(), draft.readme?.trim(),
    '通过灵感抽屉的「Harness 插件」检查并安装这个本地压缩包。安装前请查看 index.mjs。安装后插件代码将在本机运行。',
    draft.panel && `启用插件后，在插件列表中打开「${draft.panel.title.trim()}」。页面源码见 client.js。`,
  ].filter(Boolean).join('\n\n') + '\n';
  const entries = {
    'package.json': JSON.stringify(manifest, null, 2) + '\n',
    'cordis.patch.yml': JSON.stringify(patch, null, 2) + '\n',
    'index.mjs': draft.source ?? 'export function apply() {}\n',
    ...(draft.panel && { 'client.js': createPanelClient(draft) }),
    'README.md': readme,
  };
  return gzipSync(Buffer.concat([
    ...Object.entries(entries).flatMap(([name, content]) => archiveEntry(name, content)),
    Buffer.alloc(1024),
  ]));
}

const approvalKey = ({ conversationId, messageId, callId }) => JSON.stringify([conversationId, messageId, callId]);

function pruneApprovals() {
  const now = Date.now();
  for (const [key, value] of preparedDrafts) if (value.deadline <= now) preparedDrafts.delete(key);
}

export function recordPluginDraftApproval(request, receipt) {
  const key = approvalKey(request);
  pruneApprovals();
  const pending = preparedDrafts.get(key);
  if (!pending) return false;
  if (receipt.outcome !== 'allowed-once') preparedDrafts.delete(key);
  else pending.approved = true;
  return true;
}

async function verifyDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || resolve(await realpath(directory)) !== directory) {
    throw new Error('插件输出目录不能是链接或指向工作区外。');
  }
}

export async function handlePluginDraft(request, { signal, conversationKey }) {
  const { callId, messageId, draft, root, expectedRoot, conversationId } = request;
  if (!conversationId.startsWith('chat-conversation-') || !validId(callId) || !validId(messageId)) {
    throw new Error('插件草稿缺少有效的聊天调用。');
  }
  if (!isAbsolute(root) || expectedRoot !== root) throw new Error('工作区已切换，请在目标工作区重新创建插件。');
  signal.throwIfAborted();
  validateDraft(draft);
  const key = approvalKey(request);
  const digest = createHash('sha256').update(JSON.stringify([
    root, draft.name, draft.description, draft.source ?? null, draft.readme ?? null,
    draft.panel?.title ?? null, draft.panel?.source ?? null, draft.panel?.revisionOf ?? null, draft.drawer ?? null,
  ])).digest('hex');
  pruneApprovals();
  const pending = preparedDrafts.get(key);
  if (request.operation === 'plugin_draft_prepare') {
    if (pending && pending.digest !== digest) throw new Error('插件草稿已变更，请重新发起创建。');
    if (!pending) {
      if (preparedDrafts.size >= 64) throw new Error('等待确认的插件草稿太多，请稍后再试。');
      const sourceRepair = draft.source === undefined ? undefined : checkSyntax(draft.source);
      if (sourceRepair) return { prepared: false, repair: sourceRepair };
      if (draft.panel) {
        // Parse the same parenthesized function embedded in the generated client.
        // Starting it on line one keeps diagnostics relative to the supplied source.
        try { new Script(`(${panelExpression(draft.panel.source)}\n)`, { filename: 'panel.js' }); }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          return { prepared: false, repair: syntaxIssue('panel', error.stack || '', error.message) };
        }
      }
      let replay;
      if (draft.panel && /(?:onPointerMove|onMouseMove|['"]canvas['"])/.test(draft.panel.source)) {
        const { replayPluginPanel } = await import('./plugin-panel-replay.mjs');
        replay = await replayPluginPanel({ source: draft.panel.source }, { signal });
        if (!replay.passed) return { prepared: false, repair: { section: 'panel', line: replay.line,
          message: '隔离复测在「' + replay.failedStep + '」失败。' + replay.message + (replay.excerpt ? '\n' + replay.excerpt : '') } };
      }
      preparedDrafts.set(key, { digest, replay, deadline: Date.now() + 300_000, approved: false,
        direct: request.directDraftWrite === true });
    }
    return { prepared: true };
  }
  // Only the native bridge sets directDraftWrite, once per dispatch. A draft
  // prepared at a lower permission cannot inherit a subsequent elevation.
  const direct = pending?.direct && request.directDraftWrite === true;
  if (!pending || pending.digest !== digest || (!pending.approved && !direct)) throw new Error('插件草稿缺少对应的一次性确认。');
  preparedDrafts.delete(key);
  const workspace = await realpath(root);
  const output = join(workspace, outputFolder);
  await mkdir(output).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await verifyDirectory(output);
  const archiveId = createHash('sha256').update(conversationKey).update('\0').update(messageId).update('\0').update(callId).digest('hex').slice(0, 20);
  const target = join(output, archiveId);
  const version = packageVersion(draft);
  const name = `${draft.name}-${version}.tgz`;
  const path = join(target, name);
  const archive = createArchive(draft, version);
  signal.throwIfAborted();

  const acquired = await mkdir(target).then(() => true, error => {
    if (error.code !== 'EEXIST') throw error;
    return false;
  });
  await verifyDirectory(target);
  if (acquired) {
    const staged = join(target, 'package.tmp');
    try {
      await writeFile(staged, archive, { flag: 'wx', signal });
      signal.throwIfAborted();
      await rename(staged, path);
    } catch (error) {
      await unlink(staged).catch(() => {});
      await rmdir(target).catch(() => {});
      throw error;
    }
  } else {
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink() || info.size !== archive.length
      || !(await readFile(path, { signal })).equals(archive)) {
      throw new Error('这个创建请求已有不同内容，或仍在保存。请查看工作区里的已有结果。');
    }
  }
  return {
    saved: true, name: draft.name, version, installSpec: `file:${path}`,
    ...(pending.replay?.passed && { testedSteps: pending.replay.steps }),
    ...(draft.panel && { panelTitle: draft.panel.title.trim() }),
    files: [{ id: `plugin-draft-${archiveId}`, name, path, format: 'tgz', size: archive.length }],
  };
}
