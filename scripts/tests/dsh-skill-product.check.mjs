import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createProductSkillService, handleProductSkill, registerProductSkillProvider } from '../../src-tauri/harness-host/dsh-skill-product.mjs';
import { dispatchLocalFeature } from '../../src-tauri/harness-host/features/dispatch.mjs';

const fromHost = createRequire(new URL('../../src-tauri/harness-host/package.json', import.meta.url));
const { Context } = await import(pathToFileURL(fromHost.resolve('@deepseek-ai/cordis')));
const { default: SkillRegistry } = await import(pathToFileURL(fromHost.resolve('@deepseek-ai/dsh-skill')));
const workspace = String.raw`\\?\E:\projects\admitted`;
const both = { modelInvocable: true, userInvocable: true };
const definition = (name = 'fixture', fields = {}) => ({
  name, description: 'An approved fixture', content: 'Fixture Markdown.\n', ...fields,
});

async function registry(t) {
  const ctx = new Context();
  await ctx.plugin(SkillRegistry);
  t.after(() => ctx.fiber.dispose());
  return ctx;
}

test('runs against the pinned Cordis and official DSH Skill packages', async () => {
  for (const [name, version] of [
    ['@deepseek-ai/cordis', '4.2.0-alpha.3'],
    ['@deepseek-ai/dsh-skill', '0.2.3-alpha.4'],
    ['@deepseek-ai/dsh-skill-filesystem', '0.2.3-alpha.4'],
    ['@deepseek-ai/dsh-home-paths', '0.2.3-alpha.4'],
    ['@deepseek-ai/dsh-tool-skill', '0.2.3-alpha.4'],
    ['@deepseek-ai/dsh-skill-office', '0.2.3-alpha.4'],
    ['@deepseek-ai/dsh-tool-registry-native', '0.2.3-alpha.4'],
  ]) {
    const path = join(dirname(fromHost.resolve(name)), '..', 'package.json');
    assert.equal(JSON.parse(await readFile(path, 'utf8')).version, version);
  }
});

const windowsOnly = { skip: process.platform !== 'win32' || process.arch !== 'x64' };
const knownSkill = (body, extra = '') => [
  '---', 'name: fixture-skill', 'description: A project fixture', extra, '---', body,
].filter(Boolean).join('\r\n');

async function projectFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-dsh-skill-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'bound');
  await mkdir(root);
  const catalog = { operation: 'project_skill_catalog', conversationId: 'fixture-conversation', root };
  const execute = { ...catalog, operation: 'project_skill_execute', name: 'fixture-skill' };
  return { directory, root, catalog, execute };
}

function assertOnlyOffice(result) {
  assert.equal(result.tool.name, 'skill');
  assert.deepEqual(result.skills.filter(entry => !entry.source.startsWith('user-')).map(({ name, provider }) => ({ name, provider })), [
    { name: 'office', provider: 'dsh-office' },
  ]);
}

test('loads the exact bundled Office skill with bundled workspace Python in a project without SKILL.md', windowsOnly, async t => {
  const { root, catalog, execute } = await projectFixture(t);
  assertOnlyOffice(await handleProductSkill(catalog));
  const result = await handleProductSkill({ ...execute, name: 'office' });
  const path = join(dirname(fromHost.resolve('@deepseek-ai/dsh-skill-office')), '..', 'assets', 'office', 'SKILL.md');
  const bundled = (await readFile(path, 'utf8')).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, '').trim();
  assert.equal(result.name, 'office');
  assert.equal(result.provider, 'dsh-office');
  assert.equal(Object.hasOwn(result, 'resourceBase'), false);
  assert.ok(result.content.startsWith(bundled + '\n\n## Python environment\n\n'));
  assert.match(result.content, /call `load_workspace_dependencies` and run scripts with its Python executable and bundled libraries/);
  assert.doesNotMatch(result.content, /use the project's or user's existing Python/);

  await writeFile(join(root, 'SKILL.md'), knownSkill('A workspace cannot substitute the bundled skill.').replace('name: fixture-skill', 'name: office'));
  assertOnlyOffice(await handleProductSkill(catalog));
  assert.deepEqual(await handleProductSkill({ ...execute, name: 'office' }), result);
});

test('reads the bound SKILL.md using the official registered catalog and executable skill tool', windowsOnly, async t => {
  const { root, catalog, execute } = await projectFixture(t);
  const content = 'Use the fixture.\r\n\r\n```powershell\r\nthrow "only Markdown"\r\n```';
  await writeFile(join(root, 'SKILL.md'), knownSkill(content, 'whenToUse: A matching request'));

  const result = await handleProductSkill(catalog);
  assert.equal(result.tool.name, 'skill');
  assert.match(result.tool.description, /Load the full instructions for a skill/);
  assert.deepEqual(result.tool.parameters.required, ['name']);
  assert.deepEqual(Object.keys(result.tool.parameters.properties), ['name']);
  assert.deepEqual(result.skills.find(entry => entry.name === 'fixture-skill'), {
    name: 'fixture-skill', description: 'A project fixture', provider: 'drawer-product', source: 'custom', whenToUse: 'A matching request',
  });
  assert.equal(result.skills.find(entry => entry.name === 'office').provider, 'dsh-office');
  const read = await handleProductSkill(execute);
  assert.deepEqual(read, { name: 'fixture-skill', provider: 'drawer-product', content });
});

test('rejects caller-supplied paths and reads neither siblings nor linked skill files', windowsOnly, async t => {
  const { directory, root, catalog, execute } = await projectFixture(t);
  const other = join(directory, 'other.md');
  await writeFile(other, knownSkill('Outside document'));
  await writeFile(join(root, 'alternate.md'), knownSkill('Unlisted sibling'));
  assertOnlyOffice(await handleProductSkill(catalog));
  await assert.rejects(() => handleProductSkill({ ...execute, path: 'alternate.md' }), /Invalid bound/);
  await assert.rejects(() => handleProductSkill({ ...execute, name: '../other' }), /Invalid bound/);
  await link(other, join(root, 'SKILL.md'));
  assertOnlyOffice(await handleProductSkill(catalog));
  await assert.rejects(() => handleProductSkill(execute));
  const signal = AbortSignal.abort(new Error('stop the check'));
  await assert.rejects(() => handleProductSkill(catalog, { signal }), /stop the check/);
});

test('requires a current model-invocable name and rejects invalid or oversized frontmatter and body', windowsOnly, async t => {
  const { root, catalog, execute } = await projectFixture(t);
  const document = join(root, 'SKILL.md');
  await writeFile(document, knownSkill('Only available upon manual invocation', 'disable-model-invocation: true'));
  assertOnlyOffice(await handleProductSkill(catalog));
  await assert.rejects(() => handleProductSkill(execute), /not available/);
  await writeFile(document, knownSkill('User-invocation is optional', 'user-invocable: false'));
  assert.equal((await handleProductSkill(execute)).content, 'User-invocation is optional');
  await assert.rejects(() => handleProductSkill({ ...execute, name: 'unlisted' }), /not available/);
  for (const raw of [
    '# Missing frontmatter',
    knownSkill('Body', 'name: repeated'),
    knownSkill('Body', 'disableModelInvocation: true'),
    knownSkill('Body', 'disable-model-invocation: [invalid]'),
    knownSkill('Body', 'comment: ' + 'x'.repeat(5000)),
    knownSkill('x'.repeat(33 * 1024)),
    knownSkill('x'.repeat(129 * 1024)),
  ]) {
    await writeFile(document, raw);
    assertOnlyOffice(await handleProductSkill(catalog));
    await assert.rejects(() => handleProductSkill(execute), /skill/i);
  }
});

test('official sorting and exact-name loading are scoped to the host-approved workspace', async t => {
  const ctx = await registry(t);
  const selected = definition('zeta', { whenToUse: 'Use with the fixture', invocation: { ...both } });
  const admittedBody = selected.content;
  const input = [selected, definition('alpha')];
  const provider = registerProductSkillProvider(ctx, { workspace, skills: input });
  selected.content = 'Changed after registration';
  selected.invocation.userInvocable = false;
  input.push(definition('never-approved'));

  const snapshot = await ctx.skills.snapshot({ cwd: workspace });
  assert.equal(snapshot.complete, true);
  assert.deepEqual(snapshot.skills.map(s => s.name), ['alpha', 'zeta']);
  const summary = snapshot.skills[1];
  assert.equal(summary.whenToUse, 'Use with the fixture');
  for (const field of ['content', 'locator', 'path', 'resourceBase']) {
    assert.equal(Object.hasOwn(summary, field), false, field);
  }
  assert.equal((await ctx.skills.get('zeta', { cwd: workspace })).content, admittedBody);
  assert.equal((await provider.read('zeta')).content, admittedBody);
  assert.equal(await provider.read('never-approved'), undefined);
  for (const cwd of [undefined, String.raw`E:\projects\admitted`, workspace + '\\child', 'E:/other']) {
    assert.deepEqual(await ctx.skills.list({ cwd }), []);
    assert.equal(await ctx.skills.get('zeta', { cwd }), undefined);
  }
  provider.dispose();
  assert.deepEqual(await ctx.skills.list({ cwd: workspace }), []);
  assert.equal(await provider.read('zeta'), undefined);
  const replacement = registerProductSkillProvider(ctx, {
    workspace, skills: [definition('zeta', { content: 'Replacement body.' })],
  });
  assert.deepEqual(await provider.list(), []);
  assert.equal(await provider.read('zeta'), undefined);
  assert.equal((await replacement.read('zeta')).content, 'Replacement body.');
});

test('user and model catalogs honor explicit invocation permission', async t => {
  const ctx = await registry(t);
  const provider = registerProductSkillProvider(ctx, {
    workspace: '/approved/project',
    skills: [
      definition('user-only'),
      definition('model-only', { invocation: { modelInvocable: true, userInvocable: false } }),
      definition('disabled', { invocation: { modelInvocable: false, userInvocable: false } }),
    ],
  });
  assert.deepEqual((await provider.list()).map(entry => entry.name), ['user-only']);
  assert.deepEqual((await provider.list({ audience: 'model' })).map(entry => entry.name), ['model-only']);
  assert.equal(await provider.read('model-only'), undefined);
  assert.equal(await provider.read('user-only', { audience: 'model' }), undefined);
  assert.equal(await provider.read('disabled', { audience: 'model' }), undefined);
  assert.equal((await provider.read('model-only', { audience: 'model' })).content, 'Fixture Markdown.\n');
  await assert.rejects(() => provider.list({ audience: 'both' }), /audience/);
  const signal = AbortSignal.abort(new Error('fixture cancelled'));
  await assert.rejects(() => provider.list({ signal }), /fixture cancelled/);
  await assert.rejects(() => provider.read('user-only', { signal }), /fixture cancelled/);
});

test('does not read another provider even if its candidate wins the same name', async t => {
  const ctx = await registry(t);
  const outsider = { ...definition(), rank: 0, locator: 'fixture', invocation: both, source: 'custom', provider: 'other' };
  ctx.skills.registerProvider(() => ({
    name: 'other',
    list: async () => [outsider],
    get: async () => assert.fail('unapproved provider body was fetched'),
  }));
  const provider = registerProductSkillProvider(ctx, { workspace, skills: [definition()] });
  assert.deepEqual(await provider.list(), []);
  assert.equal(await provider.read('fixture'), undefined);
  assert.equal(await provider.read('../fixture'), undefined);
});

test('rejects excess data, unbound roots, duplicate names and path or command fields before registration', async t => {
  const ctx = await registry(t);
  for (const denied of [
    undefined, '.', '/', 'E:', 'E:\\', 'E:/root/../else', 'E:/root//else',
    String.raw`\\server\share\fixture`, String.raw`\\?\UNC\server\share\fixture`,
  ]) assert.throws(() => registerProductSkillProvider(ctx, { workspace: denied, skills: [] }), /workspace/);
  for (const skills of [
    [definition('bad/name')], [definition('duplicate'), definition('duplicate')],
    [definition('fixture', { path: 'outside.md' })], [definition('fixture', { run: 'shell' })],
    [definition('fixture', { content: '图'.repeat(12_000) })],
    [definition('fixture', { content: 'bad\0data' })],
    [definition('fixture', { invocation: { modelInvocable: 'yes', userInvocable: true } })],
    Array.from({ length: 5 }, (_, i) => definition(`sample-${i}`, { content: 'x'.repeat(28 * 1024) })),
    Array.from({ length: 17 }, (_, i) => definition(`sample-${i}`)),
  ]) assert.throws(() => registerProductSkillProvider(ctx, { workspace, skills }), /skill/);
  assert.deepEqual(await ctx.skills.list({ cwd: workspace }), []);
  const content = '# Fenced example\n\n```powershell\nthrow "this is only document text"\n```';
  const provider = registerProductSkillProvider(ctx, { workspace, skills: [definition('approved', { content })] });
  assert.equal((await provider.read('approved')).content, content);
});

async function writeSkill(path, name, content, flags = '') {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, knownSkill(content, flags).replace('name: fixture-skill', `name: ${name}`));
}

async function nativeFixture(t) {
  const fixture = await projectFixture(t);
  const dshHome = join(fixture.directory, 'user-dsh');
  const agentsHome = join(fixture.directory, 'user-agents');
  const custom = join(fixture.directory, 'custom');
  const service = createProductSkillService({ dshHome, agentsHome, customSkillDirs: [custom] });
  t.after(async () => { await service.dispose(); });
  const signal = new AbortController().signal;
  return { ...fixture, dshHome, agentsHome, custom, run: request => service.execute(request, signal), service };
}

test('the feature host uses its DSH_HOME even when the OS profile has an old skill catalog', async t => {
  const { directory, root } = await projectFixture(t);
  const home = join(directory, 'os-user');
  const profile = join(directory, 'harness');
  const shared = join(directory, 'shared');
  await Promise.all([
    writeSkill(join(home, '.dsh', 'skills', 'legacy', 'SKILL.md'), 'legacy', 'Old standalone client.'),
    writeSkill(join(profile, 'skills', 'active.md'), 'active', 'Current profile.'),
    writeSkill(join(shared, 'skills', 'shared.md'), 'shared', 'Configured agents directory.'),
    writeSkill(join(root, '.dsh', 'skills', 'project.md'), 'project', 'Project skill.'),
  ]);
  const dispatch = new URL('../../src-tauri/harness-host/features/dispatch.mjs', import.meta.url);
  const source = `
    import assert from 'node:assert/strict';
    import { dispatchLocalFeature } from '${dispatch.href}';
    const lifetime = new AbortController();
    const run = request => dispatchLocalFeature({ conversationId: 'fixture', ...request }, process.env.DSH_HOME, lifetime.signal);
    try {
      for (const scope of [{}, { root: process.argv[1] }]) {
        const catalog = await run({ operation: 'project_skill_catalog', ...scope });
        for (const list of [catalog.skills, catalog.userSkills]) {
          const names = list.map(skill => skill.name);
          assert(!names.includes('legacy'));
          assert(names.includes('active') && names.includes('shared'));
          assert.equal(names.includes('project'), Boolean(scope.root));
        }
        await assert.rejects(run({ operation: 'project_skill_execute', ...scope, name: 'legacy' }), /not available/);
        assert.equal((await run({ operation: 'project_skill_execute', ...scope, name: 'active' })).content, 'Current profile.');
      }
    } finally { lifetime.abort(); }
  `;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source, root], {
    windowsHide: true, timeout: 20000,
    env: { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: profile, DSH_AGENTS_HOME: shared },
  });
});

test('native Chat and Canvas lookups share project, custom and user roots with official precedence', async t => {
  const { root, run, catalog, execute, dshHome, agentsHome, custom } = await nativeFixture(t);
  await Promise.all([
    writeSkill(join(root, '.dsh', 'skills', 'primary', 'SKILL.md'), 'same-skill', 'Project .dsh wins.'),
    writeSkill(join(root, '.agents', 'skills', 'flat.md'), 'same-skill', 'Project .agents fallback.'),
    writeSkill(join(root, '.agents', 'skills', 'manual.md'), 'manual-skill', 'Manual text.', 'disable-model-invocation: true'),
    writeSkill(join(root, '.dsh', 'skills', 'office.md'), 'office', 'Counterfeit Office.'),
    writeSkill(join(custom, 'custom.md'), 'custom-skill', 'Configured custom root.'),
    writeSkill(join(dshHome, 'skills', 'personal.md'), 'same-skill', 'User fallback.'),
    writeSkill(join(agentsHome, 'skills', 'personal.md'), 'agents-skill', 'Agents user root.', 'user-invocable: false'),
  ]);
  const main = await run(catalog);
  assert.equal(main.complete, true);
  assert.deepEqual(main.skills.map(entry => [entry.name, entry.provider, entry.source]), [
    ['agents-skill', 'filesystem', 'user-agents'], ['custom-skill', 'filesystem', 'custom'],
    ['office', 'dsh-office', 'bundled'], ['same-skill', 'filesystem', 'project-dsh'],
  ]);
  assert.deepEqual(main.userSkills.map(entry => entry.name), ['custom-skill', 'manual-skill', 'office', 'same-skill']);
  const canvas = { ...execute, conversationId: 'canvas-conversation' };
  assert.deepEqual(await run({ ...canvas, name: 'same-skill' }), {
    name: 'same-skill', provider: 'filesystem', content: 'Project .dsh wins.',
  });
  await assert.rejects(run({ ...canvas, name: 'manual-skill' }), /not available/);
  const selection = { ...canvas, operation: 'project_skill_select', provider: 'filesystem' };
  assert.equal((await run({ ...selection, name: 'manual-skill' })).content, 'Manual text.');
  await assert.rejects(run({ ...selection, name: 'agents-skill' }), /not available/);
  await assert.rejects(run({ ...selection, name: 'office' }), /not available/);
  const standalone = await run({ ...catalog, root: undefined });
  assert.equal(standalone.skills.find(entry => entry.name === 'same-skill').source, 'user-dsh');
  assert.equal((await run({ ...canvas, root: undefined, name: 'same-skill' })).content, 'User fallback.');
});

test('native catalog remains inside the exact workspace and excludes linked entries', async t => {
  const { root, directory, catalog, run } = await nativeFixture(t);
  await mkdir(join(directory, '.git'));
  await writeSkill(join(directory, '.dsh', 'skills', 'parent.md'), 'parent-skill', 'Outside the project.');
  const own = join(root, '.dsh', 'skills');
  const outside = join(directory, 'outside');
  await writeSkill(join(outside, 'SKILL.md'), 'outside-skill', 'Outside the project.');
  await writeSkill(join(own, 'local.md'), 'local-skill', 'Inside the exact workspace.');
  await symlink(outside, join(own, 'linked-dir'), 'junction');
  await link(join(outside, 'SKILL.md'), join(own, 'linked-file.md'));
  const sibling = join(directory, 'sibling');
  await writeSkill(join(sibling, '.dsh', 'skills', 'sibling.md'), 'sibling-skill', 'Inside the separate workspace.');
  const [first, second] = await Promise.all([run(catalog), run({ ...catalog, root: sibling })]);
  assert.deepEqual(first.skills.map(entry => entry.name), ['local-skill', 'office']);
  assert.deepEqual(second.skills.map(entry => entry.name), ['office', 'sibling-skill']);
});

async function waitForCatalog(run, request, matches) {
  const deadline = Date.now() + 5_000;
  do {
    const result = await run(request);
    if (matches(result.skills)) return;
    await setTimeout(50);
  } while (Date.now() < deadline);
  assert.fail('The official watcher did not refresh the shared catalog');
}

test('official watchers refresh the shared cache when project and user Skills change', async t => {
  const { root, dshHome, catalog, execute, run, service } = await nativeFixture(t);
  const canvas = { ...catalog, conversationId: 'canvas-conversation' };
  assert.deepEqual((await run(catalog)).skills.map(entry => entry.name), ['office']);
  const project = join(root, '.agents', 'skills', 'new-skill', 'SKILL.md');
  const personal = join(dshHome, 'skills', 'personal.md');
  await Promise.all([
    writeSkill(project, 'new-skill', 'First body.'),
    writeSkill(personal, 'personal-skill', 'A user Skill.'),
  ]);
  await waitForCatalog(run, canvas, skills => ['new-skill', 'personal-skill'].every(name => skills.some(entry => entry.name === name)));
  assert.equal((await run({ ...execute, name: 'new-skill' })).content, 'First body.');
  await writeSkill(project, 'new-skill', 'Manual body.', 'disable-model-invocation: true');
  await assert.rejects(run({ ...execute, name: 'new-skill' }), /not available/);
  await rm(personal);
  await waitForCatalog(run, canvas, skills => !skills.some(entry => ['new-skill', 'personal-skill'].includes(entry.name)));
  await service.dispose();
});

test('selected local Skills round-trip through the native registry bridge without model access', async t => {
  const { directory, catalog } = await projectFixture(t);
  const request = { operation: 'skill_bridge_select', conversationId: catalog.conversationId, skills: [
    definition('drawer-selected-1', { content: '完整技能。'.repeat(6000) }),
    definition('drawer-selected-2'),
  ] };
  assert.deepEqual(await handleProductSkill(request, { directory }), { skills: request.skills.map(({ name, content }) => ({
    name, provider: 'drawer-product', content,
  })) });
  await assert.rejects(handleProductSkill({ ...request, skills: [definition('sample', { invocation: both })] }, { directory }), /bridge/);
  await assert.rejects(handleProductSkill({ ...catalog, operation: 'project_skill_execute', name: 'drawer-selected-1' }), /not available/);
});

test('the shipped sidecar dispatches optional-project lookups and watches the host custom root', async t => {
  const { directory, root, catalog } = await projectFixture(t);
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const run = request => dispatchLocalFeature(request, directory, lifetime.signal);
  const customDocument = join(directory, 'local-features', 'skill', 'skills', 'drawer-custom-fixture.md');
  const customName = 'drawer-custom-fixture';
  const unbound = { operation: 'project_skill_catalog', conversationId: 'standalone' };
  assert.equal((await run(unbound)).skills.some(entry => entry.name === customName), false);
  await writeSkill(customDocument, customName, 'The host-declared custom directory is shared.');
  await waitForCatalog(run, unbound, entries => entries.some(entry => entry.name === customName));
  const fromCanvas = { ...catalog, conversationId: 'canvas-chat', operation: 'project_skill_execute', name: customName };
  assert.deepEqual(await run(fromCanvas), {
    name: customName, provider: 'filesystem', content: 'The host-declared custom directory is shared.',
  });
  const select = { ...fromCanvas, operation: 'project_skill_select', provider: 'filesystem' };
  assert.deepEqual(await run(select), await run(fromCanvas));
  await assert.rejects(run({ ...select, root: 123 }), /项目绑定/);
  await assert.rejects(run({ ...unbound, operation: 'skill_bridge_select', root, skills: [] }), /项目绑定/);
  assert.deepEqual(await run({ ...unbound, operation: 'skill_bridge_select', skills: [definition('bridged')] }), {
    skills: [{ name: 'bridged', provider: 'drawer-product', content: 'Fixture Markdown.\n' }],
  });
  lifetime.abort();
});
