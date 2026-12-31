import { Context } from '@deepseek-ai/cordis';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import * as ToolFs from '@deepseek-ai/dsh-tool-fs';
import * as ToolPwsh from '@deepseek-ai/dsh-tool-pwsh';
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local';
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs';
import * as Dependencies from '@deepseek-ai/dsh-tool-workspace-dependencies';
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox';
import Subprocess from '@deepseek-ai/dsh-subprocess-local';
import Sandbox from '@deepseek-ai/dsh-sandbox-local';
import BackgroundPwshExecutor from './features/background-pwsh.mjs';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import * as ShellEnv from '@deepseek-ai/dsh-shell-env';

import { commandNames } from './features/authoring-jobs.mjs';
import { currentWait } from './features/command-wait.mjs';
import { localDrivePath } from './features/windows-drive-path.mjs';
export { commandNames };
export const authoringNames = Object.freeze(['load_workspace_dependencies', 'read', 'write', 'edit', ...commandNames]);
const modes = new Set(['read-only', 'workspace-write', 'danger-full-access']);

class AuthoringShell extends BackgroundPwshExecutor {
  async execute(spec) {
    const process = await super.execute(spec);
    const wait = currentWait.getStore();
    // Publish the process to ToolPwsh before releasing the wait. Returning
    // earlier would make the SDK treat startup as a timeout and kill the job.
    if (wait) setImmediate(() => wait.started());
    return process;
  }
}

class AuthoringJobs extends LocalJobRegistry {
  async wait(id, timeout, owner, signal) {
    const wait = currentWait.getStore();
    // A signal-less wait drains an explicit stop and must never be shortened.
    if (!wait || !signal) return super.wait(id, timeout, owner, signal);
    try {
      return await super.wait(id, timeout, owner, AbortSignal.any([signal, wait.signal]));
    } catch (error) {
      if (!wait.signal.aborted || signal.aborted || error?.name !== 'AbortError') throw error;
      // Use the SDK's ordinary timeout path: only the official tool reads
      // incremental output, promotes a foreground process and owns its id.
      return this.get(id, owner);
    }
  }
}
// ToolJobs exposes completed for every normal process exit, including nonzero.
// Preserve its lifecycle status and supply the registry's actual exit code.
// Do not echo megabytes of earlier inline scripts on every status check.
function commandJob(job, jobs) {
  const label = job.label.length <= 240 ? job.label : job.label.slice(0, 239).toWellFormed() + '…';
  const exitCode = job.status === 'completed' ? jobs.get(job.id).exitCode : undefined;
  return { ...job, label, ...(Number.isInteger(exitCode) && { exitCode }) };
}
const beneath = (root, file) => { const rel = relative(root, file); return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };

// Use only the file tool's own static SDK guidance. Assembling the whole session
// prompt here would also pick up unrelated tools and runtime context.
function fileDescription({ name, description, guidance }, sandboxMode) {
  if (!['read', 'write', 'edit'].includes(name) || (sandboxMode === 'read-only' && name !== 'read')
    || guidance?.order !== `TOOL_${name.toUpperCase()}`
    || (guidance.section !== undefined && guidance.section !== `tool:${name}`)
    || typeof guidance.text !== 'string' || !guidance.text) return description;
  const combined = `${description} ${guidance.text}`;
  // search_tools previews the first 240 characters. Never advertise a partial instruction.
  return combined.length <= 240 ? combined : description;
}

// Normalize structured tool paths only. Never rewrite PowerShell source.
function ordinaryPath(input) {
  return process.platform === 'win32' && typeof input === 'string' && input.startsWith('\\\\?\\')
    ? localDrivePath(input)?.absolute : input;
}

// The native permission selects the boundary. Full access keeps the workspace
// as the default cwd, but can target ordinary files on other local drives.
async function checkedPath(root, input, policy, protectedRoots) {
  input = ordinaryPath(input);
  if (typeof input !== 'string' || !input || input.includes('\0') || input.length > 4096) throw new Error('Invalid workspace path.');
  if (process.platform === 'win32' && (/^[\\/]{2}|^[A-Za-z]:(?![\\/])/u.test(input))) throw new Error('Invalid local path.');
  const absolute = resolve(root, input);
  let boundary = root;
  const checkPrivate = path => {
    if (protectedRoots.some(dir => beneath(dir, path))) throw new Error('该路径属于应用内部数据，请使用当前会话的工作目录或普通本地目录。');
  };
  if (!beneath(root, absolute)) {
    if (policy.mode !== 'danger-full-access') throw new Error('File path is outside the bound workspace.');
    if (process.platform === 'win32' && !localDrivePath(absolute)) throw new Error('Invalid local path.');
    checkPrivate(absolute);
    boundary = parse(absolute).root;
  }
  const tail = relative(boundary, absolute).split(sep).filter(Boolean);
  let current = boundary;
  for (const part of tail) {
    if (/[:\u0000-\u001f]/u.test(part)) throw new Error('Invalid workspace path.');
    current = join(current, part);
    try {
      const entry = await lstat(current);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1))) throw new Error('Linked workspace paths are unavailable.');
      const canonical = await realpath(current);
      if (!beneath(boundary, canonical)) throw new Error('Workspace path redirects outside its scope.');
      if (boundary !== root) checkPrivate(canonical);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return absolute;
}

// checkedPath also supports not-yet-created output files. A process cwd,
// however, must already be a directory. Do not turn a malformed cwd into
// either an ENOENT for the bundled runner or a command in a different folder.
async function commandDirectory(workspace, input, policy, protectedRoots) {
  input = ordinaryPath(input);
  if (typeof input !== 'string' || !input.trim() || input.length > 4096
    || /[\x00-\x1f]/u.test(input)
    || (process.platform === 'win32' && (/^[A-Za-z]:(?![\\/])/u.test(input) || /[<>"|?*]/u.test(input)))) return;
  const candidate = await checkedPath(workspace, input, policy, protectedRoots);
  try {
    if ((await lstat(candidate)).isDirectory()) return candidate;
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
}

/** Compose the actual alpha.4 file/Pwsh/dependency plugins; no template writer or host Python fallback. */
export async function nativeAuthoring({ root, sandboxMode, primaryRuntime, sessionKey = '', protectedRoots = [] }) {
  if (!modes.has(sandboxMode)) throw new Error('Native authoring requires a trusted sandbox mode.');
  if (typeof primaryRuntime !== 'string' || !isAbsolute(primaryRuntime)) throw new Error('Bundled primary runtime is unavailable.');
  const workspace = await realpath(root);
  const ctx = new Context();
  const definitions = new Map();
  const policy = Object.freeze({ mode: sandboxMode, workspaceRoot: workspace,
    sessionId: `drawer-authoring-${createHash('sha256').update(JSON.stringify([workspace, sessionKey])).digest('hex')}` });
  ctx.provide('sandboxPolicy', { defaultMode: sandboxMode, resolve: () => policy });
  ctx.provide('workingDirectory', { get: () => workspace, ensure: async () => workspace, environment: () => undefined });
  ctx.provide('tools', { register(tool) { definitions.set(tool.name, tool); return () => definitions.delete(tool.name); } });
  try {
    await ctx.plugin(SessionData);
    await ctx.plugin(SessionProjection);
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(SandboxedFileSystem, { cwd: workspace });
    const fs = ctx.fs;
    const originalResolve = fs.resolve.bind(fs);
    const resolveFile = input => checkedPath(workspace, input, policy, protectedRoots);
    fs.resolve = async (input, options) => originalResolve(await resolveFile(input), { ...options, cwd: workspace });
    const originalLstat = fs.lstat.bind(fs);
    fs.lstat = async (input, options, signal) => originalLstat(await resolveFile(input), { ...options, cwd: workspace }, signal);
    await ctx.plugin(ToolFs, { read: true, write: true, edit: true, readImage: false, applyPatch: false,
      readLimit: 200, readMaxLineLength: 2000, readMaxBytes: 32000, readStreamMinSize: 1024 * 1024 });
    await ctx.plugin(Subprocess);
    await ctx.plugin(Sandbox);
    await ctx.plugin(AuthoringShell, { cwd: workspace, timeoutMs: 45_000, maxTimeoutMs: 600_000,
      maxOutputBytes: 32_000, maxSpillBytes: 32_000 });
    await ctx.plugin(ShellEnv, { dshHome: join(dirname(workspace), 'authoring-home') });
    await ctx.plugin(AuthoringJobs, { retainBytes: 32_000, settledRetainBytes: 16_000 });
    await ctx.plugin(ToolJobs, { completionDelivery: 'quiet' });
    await ctx.plugin(ToolPwsh, { enableRunInBackground: true, promoteOnTimeout: true });
    await ctx.plugin(Dependencies, { source: primaryRuntime });
    // Use the official per-shell environment. Leave the user's PATH, project
    // environments and commands unchanged. Only resolve the payload for jobs.
    let shellRuntime;
    function prepareShellRuntime() {
      return Dependencies.resolvePrimaryRuntime(primaryRuntime).then(({ python }) => ctx.shellEnv.register({
        name: 'workspace-dependencies',
        variables: { DSH_PYTHON_EXECUTABLE: { description: 'Absolute path to the bundled Python interpreter.' } },
        resolve: () => ({ DSH_PYTHON_EXECUTABLE: python }),
      }), () => undefined); // A missing optional runtime must not disable ordinary shell work.
    }
    const selected = new Map();
    for (const name of authoringNames) {
      const actual = definitions.get(name === 'run_command' ? 'pwsh' : name);
      if (!actual) throw new Error(`Official authoring tool failed to register: ${name} (${[...definitions.keys()].join(',')})`);
      const tool = { ...actual, name, description: fileDescription(actual, sandboxMode), parameters: structuredClone(actual.parameters) };
      // Native owns permission changes. Never advertise a second model-controlled escalation channel.
      delete tool.parameters.properties?.sandbox_permissions;
      delete tool.parameters.properties?.justification;
      selected.set(name, tool);
    }
    return {
      tools: selected,
      jobs: ctx.jobs,
      async execute(name, args, execution) {
        if (args.sandbox_permissions !== undefined || args.justification !== undefined) {
          throw new Error('Native permissions cannot be overridden by tool arguments.');
        }
        if (commandNames.includes(name) && sandboxMode === 'read-only') throw new Error('Native file policy is read-only.');
        if (name === 'run_command') {
          if (args.workdir !== undefined) {
            const workdir = await commandDirectory(workspace, args.workdir, policy, protectedRoots);
            if (!workdir) return { kind: 'argument_rejection', code: 'INVALID_COMMAND_WORKDIR',
              dispatched: false, outcome: 'needs_adjustment',
              error: '命令未启动。workdir 不是有效的工作目录。使用当前工作区时省略 workdir，或提供'
                + (sandboxMode === 'danger-full-access' ? '已存在的本地文件夹。' : '工作区内已存在的文件夹。') + '文件路径应放在命令中。' };
            args = { ...args, workdir };
          }
          shellRuntime ??= prepareShellRuntime();
          await shellRuntime;
        }
        execution.signal.throwIfAborted();
        const result = await selected.get(name).execute(args, { ...execution, agent: undefined });
        if (currentWait.getStore()?.signal.aborted &&
            (result.kind === 'promoted' || (name === 'job_output' && ['running', 'stopping'].includes(result.job.status)))) {
          result.releasedForInput = true;
        }
        // Rust adds the native receipt binding to object results only.
        if (name === 'job_list') return { jobs: result.map(job => commandJob(job, ctx.jobs)) };
        if (name === 'job_output' || name === 'job_kill') return { ...result, job: commandJob(result.job, ctx.jobs) };
        return result;
      },
      dispose: () => ctx.fiber.dispose(),
    };
  } catch (error) { await ctx.fiber.dispose(); throw error; }
}
