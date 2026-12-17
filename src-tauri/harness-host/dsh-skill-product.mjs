import { AsyncLocalStorage } from 'node:async_hooks';
import { join, posix, win32 } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import { resolveAgentsHome, resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SkillRegistry, { isModelInvocable, isSkillName, isUserInvocable } from '@deepseek-ai/dsh-skill';
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem';
import * as OfficeSkill from '@deepseek-ai/dsh-skill-office';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill';
import Tools, { projectToolSchema } from '@deepseek-ai/dsh-tools';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import { isMap, parseDocument } from 'yaml';
import { localPath, readSkillFile, skillFileSystem, skillFileVersion } from './features/skill-files.mjs';

const PROVIDER = 'drawer-product';
const OFFICE_PROVIDER = 'dsh-office';
const OFFICE_NAME = 'office';
const FILESYSTEM_PROVIDER = 'filesystem';
const MAX_WATCHED_PROJECTS = 16;
const MAX_SKILLS = 16;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_BRIDGED_BODY_BYTES = 120_000;
const MAX_TOTAL_BYTES = 128 * 1024;
const MAX_FRONTMATTER_BYTES = 4096;
const SKILL_FIELDS = ['name', 'description', 'whenToUse', 'content', 'invocation'];
const INVOCATION_FIELDS = ['userInvocable', 'modelInvocable'];
const TEXT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f]/u;

function onlyKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Object.keys(value).every(key => keys.includes(key));
}

// Native owns workspace selection and canonicalization. The provider matches
// that exact workspace token and never uses it to open a path.
function explicitWorkspace(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || Buffer.byteLength(value) > 4096
    || SINGLE_LINE_CONTROL.test(value)) return false;
  const localPath = value.replace(/^\\\\\?\\(?=[a-z]:\\)/iu, '');
  const windows = /^[a-z]:[\\/]/iu.test(localPath);
  const path = windows ? win32 : posix;
  if (!path.isAbsolute(localPath) || (!windows && localPath.startsWith('//'))) return false;
  const tail = localPath.slice(path.parse(localPath).root.length);
  const parts = tail.split(windows ? /[\\/]/u : '/');
  return parts.every(part => part && part !== '.' && part !== '..');
}

function boundedText(value, limit, multiline = false) {
  return typeof value === 'string' && value.length <= limit && value.isWellFormed()
    && !!value.trim() && Buffer.byteLength(value) <= limit
    && !(multiline ? TEXT_CONTROL : SINGLE_LINE_CONTROL).test(value);
}

function acceptedName(name) {
  return typeof name === 'string' && name.length <= 64 && isSkillName(name);
}

function admitSkills(skills, maxBodyBytes = MAX_BODY_BYTES) {
  if (!Array.isArray(skills) || skills.length > MAX_SKILLS) throw new Error('Invalid product skill catalog');
  let total = 0;
  const definitions = new Map();
  for (const skill of skills) {
    if (!onlyKeys(skill, SKILL_FIELDS) || !acceptedName(skill.name) || definitions.has(skill.name)
      || !boundedText(skill.description, 480) || !boundedText(skill.content, maxBodyBytes, true)
      || (skill.whenToUse !== undefined && !boundedText(skill.whenToUse, 480))) {
      throw new Error('Invalid product skill definition');
    }
    const policy = skill.invocation === undefined
      ? { userInvocable: true, modelInvocable: false }
      : skill.invocation;
    if (!onlyKeys(policy, INVOCATION_FIELDS) || typeof policy.userInvocable !== 'boolean'
      || typeof policy.modelInvocable !== 'boolean') throw new Error('Invalid product skill invocation policy');
    total += Buffer.byteLength(skill.name) + Buffer.byteLength(skill.description)
      + Buffer.byteLength(skill.content) + Buffer.byteLength(skill.whenToUse ?? '');
    if (total > MAX_TOTAL_BYTES) throw new Error('Product skill catalog exceeds its byte limit');
    definitions.set(skill.name, Object.freeze({
      name: skill.name, description: skill.description,
      ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
      invocation: Object.freeze({ userInvocable: policy.userInvocable, modelInvocable: policy.modelInvocable }),
      source: 'custom', provider: PROVIDER, content: skill.content,
    }));
  }
  return definitions;
}

/**
 * Register host-approved skill bodies on a mounted official DSH SkillRegistry.
 * Each entry has name, description, content, optional whenToUse and invocation.
 * Workspace is the host's exact canonical workspace spelling. Use a separate
 * registry context for each turn or bound workspace.
 */
export function registerProductSkillProvider(ctx, input, maxBodyBytes) {
  if (!onlyKeys(input, ['workspace', 'skills']) || !explicitWorkspace(input.workspace)) {
    throw new Error('Product skills require an explicit local workspace');
  }
  const { workspace } = input;
  const definitions = admitSkills(input.skills, maxBodyBytes);
  const candidates = new Map([...definitions].map(([name, { content, ...summary }]) => [
    name, Object.freeze({ ...summary, rank: 250, locator: name }),
  ]));
  let lifetime;
  const dispose = ctx.skills.registerProvider(control => {
    lifetime = control.signal;
    return {
      name: PROVIDER,
      async list({ cwd, signal }) {
        lifetime.throwIfAborted();
        signal?.throwIfAborted();
        return cwd === workspace ? [...candidates.values()] : [];
      },
      async get(candidate, { cwd, signal }) {
        lifetime.throwIfAborted();
        signal?.throwIfAborted();
        return cwd === workspace && candidates.get(candidate.locator) === candidate
          ? definitions.get(candidate.locator) : undefined;
      },
    };
  });

  function policy(audience) {
    if (audience === 'user') return isUserInvocable;
    if (audience === 'model') return isModelInvocable;
    throw new Error('Invalid product skill audience');
  }

  return Object.freeze({
    async list({ signal, audience = 'user' } = {}) {
      const invocable = policy(audience);
      signal?.throwIfAborted();
      if (lifetime.aborted) return [];
      const skills = await ctx.skills.list({ cwd: workspace, signal });
      return lifetime.aborted ? [] : skills.filter(
        entry => entry.provider === PROVIDER && candidates.has(entry.name) && invocable(entry),
      );
    },
    async read(name, { signal, audience = 'user' } = {}) {
      const invocable = policy(audience);
      signal?.throwIfAborted();
      const definition = acceptedName(name) ? definitions.get(name) : undefined;
      if (lifetime.aborted || !definition || !invocable(definition)) return undefined;
      const options = { cwd: workspace, signal };
      const candidate = (await ctx.skills.list(options)).find(entry => entry.name === name);
      if (lifetime.aborted || candidate?.provider !== PROVIDER || !invocable(candidate)) return undefined;
      const loaded = await ctx.skills.get(name, options);
      return !lifetime.aborted && loaded === definition ? loaded : undefined;
    },
    dispose,
  });
}

function parseKnownSkill(text) {
  if (Buffer.byteLength(text) > MAX_BODY_BYTES + MAX_FRONTMATTER_BYTES + 16) {
    throw new Error('Project SKILL.md exceeds its byte limit');
  }
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
  if (!match || Buffer.byteLength(match[1]) > MAX_FRONTMATTER_BYTES) {
    throw new Error('Project SKILL.md requires bounded YAML frontmatter');
  }
  const doc = parseDocument(match[1], { schema: 'core', uniqueKeys: true, stringKeys: true });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)
    || ['disableModelInvocation', 'modelInvocable', 'userInvocable'].some(key => doc.has(key))) {
    throw new Error('Invalid project skill frontmatter');
  }
  function flag(key) {
    if (!doc.has(key)) return undefined;
    const value = doc.get(key);
    if (typeof value === 'boolean') return value;
    if (value === 1 || value === 0) return value === 1;
    if (typeof value === 'string') {
      if (/^(1|true|yes|on)$/iu.test(value)) return true;
      if (/^(0|false|no|off)$/iu.test(value)) return false;
    }
    throw new Error('Invalid project skill invocation flag');
  }
  return {
    name: doc.get('name'), description: doc.get('description'), whenToUse: doc.get('whenToUse'),
    content: text.slice(match[0].length).trim(),
    invocation: {
      modelInvocable: flag('disable-model-invocation') !== true,
      userInvocable: flag('user-invocable') !== false,
    },
  };
}

const legacySkillPath = root => join(root, 'SKILL.md');
const visibleSummary = ({ name, description, whenToUse, provider, source }) => ({
  name, description, provider, source, ...(whenToUse === undefined ? {} : { whenToUse }),
});
const visibleSkill = ({ name, provider, content }) => ({ name, provider, content });

async function readLegacySkill(cwd, signal) {
  if (!cwd) return undefined;
  try {
    let content;
    if (process.platform === 'win32' && process.arch === 'x64') {
      const { handleProjectSearch } = await import('./features/project-search.mjs');
      const document = await handleProjectSearch({ operation: 'project_search', mode: 'read', root: cwd, path: 'SKILL.md' }, { signal });
      if (document.truncated) return undefined;
      content = document.content;
    } else {
      content = await readSkillFile(legacySkillPath(cwd), signal);
    }
    const skill = parseKnownSkill(content);
    if (skill.name !== OFFICE_NAME) return admitSkills([skill]).get(skill.name);
  } catch {
    signal?.throwIfAborted();
  }
}

export function createProductSkillService({
  dshHome, agentsHome, customSkillDirs = [], watch = true,
} = {}) {
  const ctx = new Context();
  const workspace = new AsyncLocalStorage();
  const scope = Object.freeze({});
  const legacyVersions = new Map();
  let invalidateLegacy;
  let disposed;
  const ready = (async () => {
    await ctx.plugin(SkillRegistry);
    await ctx.plugin(OfficeSkill, { pythonEnvironment: 'workspace-dependencies' });
    // Leave omitted roots undefined. The SDK then honors the host's DSH_HOME
    // before considering the standalone client's ~/.dsh directory.
    const homes = { dshHome: resolveDshHome(dshHome), agentsHome: resolveAgentsHome(agentsHome) };
    const customRoots = customSkillDirs.map(localPath);
    const sharedRoots = [join(homes.dshHome, 'skills'), join(homes.agentsHome, 'skills'), ...customRoots];
    ctx.provide('fs', skillFileSystem(() => workspace.getStore(), sharedRoots));
    let filesystem;
    ctx.skills.registerProvider(control => {
      filesystem = new FileSystemSkillProvider(ctx, control, {
        ...homes, customSkillDirs: customRoots, providerName: FILESYSTEM_PROVIDER,
        watch, watchMaxProjects: MAX_WATCHED_PROJECTS, watchFollowSymlinks: false,
      });
      return {
        name: filesystem.name,
        async list(options) {
          const result = await filesystem.list(options);
          const candidates = (Array.isArray(result) ? result : result.candidates).filter(entry =>
            entry.name !== OFFICE_NAME && entry.source !== 'bundled' && acceptedName(entry.name)
            && boundedText(entry.description.replace(/\s+/gu, ' ').trim(), 1024)
            && (entry.whenToUse === undefined || boundedText(entry.whenToUse.replace(/\s+/gu, ' ').trim(), 1024)),
          ).map(entry => ({
            ...entry, description: entry.description.replace(/\s+/gu, ' ').trim(),
            ...(entry.whenToUse === undefined ? {} : { whenToUse: entry.whenToUse.replace(/\s+/gu, ' ').trim() }),
          }));
          return { candidates, complete: Array.isArray(result) || result.complete };
        },
        async get(candidate, options) {
          const skill = await filesystem.get(candidate, options);
          if (skill && boundedText(skill.content, MAX_BODY_BYTES, true)) return skill;
        },
      };
    });
    ctx.effect(function* () { yield () => filesystem.dispose(); }, 'Product skill watchers');
    ctx.skills.registerProvider(control => {
      invalidateLegacy = control.invalidate;
      return {
        name: PROVIDER,
        async list({ cwd, signal }) {
          const skill = await readLegacySkill(cwd, signal);
          if (!skill) return [];
          const { content: _content, ...summary } = skill;
          return [{ ...summary, source: 'custom', rank: 250, locator: skill.name }];
        },
        async get(candidate, { cwd, signal }) {
          const skill = await readLegacySkill(cwd, signal);
          if (skill?.name === candidate.locator) return skill;
        },
      };
    });
    ctx.provide('workingDirectory', {
      // The product bridge admits only local workspaces, never remote environments.
      environment() { return undefined; },
      async ensure(agent, signal) {
        signal.throwIfAborted();
        if (agent !== scope) throw new Error('Invalid project skill scope');
        return workspace.getStore();
      },
    });
    await ctx.plugin(SessionProjection);
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false });
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(Tools);
    await ctx.plugin(NativeRegistry);
    await ctx.plugin(ToolSkill);
    const tool = ctx.tools.get('skill', scope);
    if (!tool) throw new Error('Official skill tool is unavailable');
    const schema = projectToolSchema(tool, true);
    return { tool, schema };
  })();

  async function execute(request, signal) {
    const { tool, schema } = await ready;
    if (disposed) throw new Error('Product skill service is closed');
    signal.throwIfAborted();
    const cwd = request.root === undefined ? undefined : localPath(request.root);
    return workspace.run(cwd, async () => {
      if (cwd !== undefined) {
        const version = await skillFileVersion(legacySkillPath(cwd)).catch(() => undefined);
        if (legacyVersions.get(cwd) !== version || !legacyVersions.has(cwd)) invalidateLegacy();
        legacyVersions.delete(cwd);
        legacyVersions.set(cwd, version);
        if (legacyVersions.size > MAX_WATCHED_PROJECTS) legacyVersions.delete(legacyVersions.keys().next().value);
      }
      const options = { cwd, signal, scope };
      const catalog = await ctx.skills.snapshot(options);
      const skills = catalog.skills.filter(isModelInvocable);
      const userSkills = catalog.skills.filter(isUserInvocable);
      if (request.operation === 'project_skill_catalog') {
        return { tool: skills.length ? schema : null, skills: skills.map(visibleSummary),
          userSkills: userSkills.map(visibleSummary), complete: catalog.complete };
      }
      if (request.operation === 'project_skill_select') {
        if (userSkills.some(entry => entry.name === request.name && entry.provider === request.provider)) {
          const selected = await ctx.skills.get(request.name, options);
          if (selected?.provider === request.provider && isUserInvocable(selected)) return visibleSkill(selected);
        }
      } else if (skills.some(entry => entry.name === request.name)) {
        const result = await tool.execute({ name: request.name }, { agent: scope, signal });
        signal.throwIfAborted();
        // Asset paths are intentionally not IPC values. The caller's product
        // tools remain responsible for access to any referenced resources.
        return visibleSkill(result);
      }
      throw new Error('Skill is not available in the current scope');
    });
  }

  return Object.freeze({ execute, dispose() {
    disposed ??= ready.catch(() => {}).then(() => ctx.fiber.dispose());
    return disposed;
  } });
}

async function selectBridgedSkills(request, directory, signal) {
  if (!onlyKeys(request, ['id', 'conversationId', 'operation', 'skills']) || !explicitWorkspace(directory)
    || !Array.isArray(request.skills) || request.skills.some(entry => !onlyKeys(entry, ['name', 'description', 'content']))) {
    throw new Error('Invalid selected skill bridge request');
  }
  const ctx = new Context();
  try {
    await ctx.plugin(SkillRegistry);
    const provider = registerProductSkillProvider(ctx, { workspace: directory, skills: request.skills }, MAX_BRIDGED_BODY_BYTES);
    const skills = await Promise.all(request.skills.map(({ name }) => provider.read(name, { signal })));
    if (skills.some(skill => skill === undefined)) throw new Error('Selected skill is no longer available');
    return { skills: skills.map(visibleSkill) };
  } finally {
    await ctx.fiber.dispose();
  }
}

const hostServices = new WeakMap();

export async function handleProductSkill(request, { signal, directory } = {}) {
  const lifetime = signal;
  signal ??= new AbortController().signal;
  signal.throwIfAborted();
  if (!boundedText(request?.conversationId, 160)) throw new Error('Invalid bound project skill request');
  if (request.operation === 'skill_bridge_select') return selectBridgedSkills(request, directory, signal);
  const model = request.operation === 'project_skill_execute';
  const selected = request.operation === 'project_skill_select';
  if ((!model && !selected && request.operation !== 'project_skill_catalog')
    || !onlyKeys(request, ['id', 'conversationId', 'operation', 'root', ...(model || selected ? ['name'] : []),
      ...(selected ? ['provider'] : [])])
    || (request.root !== undefined && !explicitWorkspace(request.root))
    || ((model || selected) && !acceptedName(request.name))
    || (selected && ![PROVIDER, OFFICE_PROVIDER, FILESYSTEM_PROVIDER].includes(request.provider))) {
    throw new Error('Invalid bound project skill request');
  }

  if (lifetime && directory) {
    let service = hostServices.get(lifetime);
    if (!service) {
      service = createProductSkillService({ customSkillDirs: [join(directory, 'skills')] });
      hostServices.set(lifetime, service);
      lifetime.addEventListener('abort', () => { void service.dispose(); }, { once: true });
    }
    return service.execute(request, signal);
  }
  const service = createProductSkillService({ watch: false });
  try { return await service.execute(request, signal); }
  finally { await service.dispose(); }
}

