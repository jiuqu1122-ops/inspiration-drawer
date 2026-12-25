import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtemp, mkdir, copyFile, readFile, writeFile, readdir, rm, realpath, rename, symlink, unlink } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const hook = fileURLToPath(new URL('../../src-tauri/windows/installer-hooks.nsh', import.meta.url));
const target = process.env.CARGO_TARGET_DIR || fileURLToPath(new URL('../../src-tauri/target/', import.meta.url));
const generated = ['release', 'debug'].map(mode => join(target, mode, 'nsis', 'x64'))
  .find(dir => existsSync(join(dir, 'installer.nsi')) && existsSync(join(dir, 'utils.nsh')));
const template = generated && readFileSync(join(generated, 'installer.nsi'), 'utf8');
const plugins = template?.match(/!define ADDITIONALPLUGINSPATH "([^"]+)"/)?.[1];
const compiler = [
  process.env.MAKENSIS,
  plugins && join(plugins, '..', '..', '..', 'makensis.exe'),
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'tauri', 'NSIS', 'makensis.exe'),
].find(path => path && existsSync(path));

// Compile the actual preflight, failure callback and finalizer into an isolated
// fixture. No Tauri installer, shortcut, uninstaller or registry writes are run.
const fixture = String.raw`
Unicode true
RequestExecutionLevel user
Name "Harness test"
OutFile "probe.exe"
!include LogicLib.nsh
; Tauri's original macro uses process names only. Reject the test if it
; survives instead of running any process management on the host.
!macro CheckIfAppIsRunning executableName productName
  !error "Tauri name-based check must be replaced"
!macroend
!macro IsShortcutTarget shortcut target
  Push 0
!macroend
!include "Win\COM.nsh"
!include "${hook}"
; This order matches Tauri: variable definitions follow the hook include.
!define MAINBINARYNAME "inspiration-drawer"
!define PRODUCTNAME "Inspiration Drawer"
!define MANUPRODUCTKEY "Software\HarnessTemporaryInstallerFixture"
AutoCloseWindow true
Function .onInit
  StrCpy $INSTDIR "$EXEDIR\灵感 harness"
  ; Suppress fixture UI pages. Restore the caller's actual mode around
  ; extraction and checks. Cases expecting a blocked install always pass /S.
  IfSilent +2
    StrCpy $R9 "normal"
  SetSilent silent
FunctionEnd
Section
  StrCmp $R9 "normal" 0 +2
    SetSilent normal
  SetOutPath "$INSTDIR"
  !insertmacro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "inspiration-drawer.exe" "Inspiration Drawer"
  IfFileExists "$EXEDIR\abort" 0 +2
    Abort "simulated cancellation"
  CreateDirectory "$INSTDIR\h"
  File "/oname=h\node.exe" "new-runtime"
  File "/oname=h\worker.mjs" "new-runtime"
  File "/oname=h\turn-worker.mjs" "new-runtime"
  IfFileExists "$EXEDIR\incomplete" 0 +3
    FileOpen $0 "$INSTDIR\h\node.exe" w
    FileClose $0
  ; The fixture worker voluntarily exits on seeing the new file.
  StrCpy $4 60
  wait_for_worker:
    IfFileExists "$EXEDIR\exited" finish
    Sleep 50
    IntOp $4 $4 - 1
    IntCmp $4 0 finish finish wait_for_worker
  finish:
    Call FinishHarnessRuntime
    SetSilent silent
SectionEnd
`;

function isolatedInstaller() {
  if (!generated) return fixture;
  // Exercise the real utility macros and Tauri's exact call order, retaining
  // none of its payload, shortcuts, registry writes or restart actions.
  const section = template.match(/Section Install\s+(SetOutPath \$INSTDIR\s+!ifmacrodef NSIS_HOOK_PREINSTALL\s+!insertmacro NSIS_HOOK_PREINSTALL\s+!endif\s+!insertmacro CheckIfAppIsRunning "\$\{MAINBINARYNAME\}\.exe" "\$\{PRODUCTNAME\}")/);
  assert.ok(section, 'verify the updated Tauri installation template before continuing');
  return fixture.replace(/; Tauri's original macro[^]*?!include "Win\\COM\.nsh"/, () =>
    '!include "Win\\COM.nsh"\n!include "' + join(generated, 'utils.nsh') + '"')
    .replace(/SetOutPath "\$INSTDIR"[^]*?!insertmacro CheckIfAppIsRunning "inspiration-drawer\.exe" "Inspiration Drawer"/, () => section[1]);
}

test('installer waits for its own app and releases only the locked bundled runtime', {
  skip: process.platform !== 'win32' || (!compiler && !process.env.CI) ? 'requires Windows and Tauri NSIS' : false,
  timeout: 90000,
}, async t => {
  assert.ok(compiler, 'Tauri NSIS compiler not found');
  assert.ok(existsSync(join(dirname(compiler), 'Plugins', 'x86-unicode', 'System.dll')), 'NSIS System.dll missing');
  t.diagnostic('NSIS: ' + compiler + ', template: ' + (generated || 'standalone fixture'));
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'drawer-upgrade-'));
  const app = join(root, '灵感 harness');
  const main = join(app, 'inspiration-drawer.exe');
  const node = join(app, 'h', 'node.exe');
  const other = join(root, 'other', 'h', 'node.exe');
  const otherMain = join(root, 'other', 'inspiration-drawer.exe');
  const retired = join(root, 'exited');
  const abort = join(root, 'abort');
  const workers = [];
  const start = async (exe, source) => {
    const proc = spawn(exe, ['-e', source + '; console.log("ready")', root], {
      cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
    });
    const ended = once(proc, 'exit');
    workers.push({ proc, ended });
    await Promise.race([once(proc.stdout, 'data'), ended.then(() => { throw Error('fixture failed to start'); })]);
    return { proc, ended };
  };
  t.after(async () => {
    for (const { proc, ended } of workers) {
      if (proc.exitCode === null) proc.stdin.end();
      await ended;
    }
    assert.ok((await realpath(root)).startsWith(base + sep + 'drawer-upgrade-'));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  await mkdir(app, { recursive: true });
  await mkdir(join(root, 'other', 'h'), { recursive: true });
  await writeFile(join(root, 'new-runtime'), 'updated runtime');
  await writeFile(join(root, 'probe.nsi'), isolatedInstaller());
  // Never run a generated test program that could terminate a real process.
  const { stdout } = await run(compiler, ['/PPO', '/INPUTCHARSET', 'UTF8', '/OUTPUTCHARSET', 'UTF8', 'probe.nsi'], { cwd: root, windowsHide: true });
  assert.doesNotMatch(stdout, /::(?:KillProcess|FindProcess)/i);
  assert.match(stdout, /CreateFileW.+inspiration-drawer\.exe/);
  await run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', 'probe.nsi'], { cwd: root, windowsHide: true });
  const install = args => run(join(root, 'probe.exe'), args, { cwd: root, windowsHide: true, timeout: 18000 });
  await copyFile(process.execPath, otherMain);
  const otherApp = await start(otherMain, 'process.stdin.resume()');
  await writeFile(retired, '');
  await install(['/S']);
  assert.equal(await readFile(node, 'utf8'), 'updated runtime');
  assert.equal(otherApp.proc.exitCode, null);
  await writeFile(join(app, 'h', 'user.txt'), 'preserve');
  await writeFile(node, 'not owned');
  await assert.rejects(install(['/S']), error => error.code === 2);
  assert.equal(await readFile(node, 'utf8'), 'not owned');
  await copyFile(process.execPath, main);
  await writeFile(join(root, 'incomplete'), '');
  await assert.rejects(install(['/S', '/UPDATE']), error => error.code === 2);
  await rm(join(root, 'incomplete'));
  await rm(node);
  const beforeWorker = await start(main, 'process.stdin.resume()');
  await assert.rejects(install(['/S', '/UPDATE']), error => error.code === 2);
  assert.equal(beforeWorker.proc.exitCode, null);
  assert.equal(existsSync(node), false);
  beforeWorker.proc.stdin.end();
  await beforeWorker.ended;
  await copyFile(process.execPath, other);
  const unrelated = await start(other, 'process.stdin.resume()');
  await rename(join(app, 'h'), join(app, 'original'));
  await mkdir(join(root, 'empty'));
  await symlink(join(root, 'empty'), join(app, 'h'), 'junction');
  await assert.rejects(install(['/S', '/UPDATE']), error => error.code === 2);
  await unlink(join(app, 'h'));
  assert.deepEqual(await readdir(join(root, 'empty')), []);
  await writeFile(join(root, 'other', 'h', 'worker.mjs'), 'other worker');
  await symlink(join(root, 'other', 'h'), join(app, 'h'), 'junction');
  await assert.rejects(install(['/S']), error => error.code === 2);
  await unlink(join(app, 'h'));
  await rename(join(app, 'original'), join(app, 'h'));
  assert.equal(unrelated.proc.exitCode, null);
  for (const args of [[], ['/P', '/R', '/UPDATE', '/ARGS'], ['/S', '/R', '/UPDATE', '/ARGS'], ['/S', '/UPDATE']]) {
    await rm(retired, { force: true });
    await copyFile(process.execPath, node);
    const old = await start(node, `
      const fs = require('node:fs');
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(0));
      setInterval(() => {
        try {
          if (fs.statSync(process.execPath).size > 100) return;
          if (!fs.existsSync('main-exited')) process.exit(1);
          fs.writeFileSync('exited', 'ok');
          process.exit(0);
        } catch {}
      }, 25)
    `);
    await rm(join(root, 'main-exited'), { force: true });
    const running = await start(main, "setTimeout(() => require('node:fs').writeFileSync('main-exited',''), 1500)");
    await install(args);
    assert.equal(running.proc.exitCode, 0);
    assert.equal(await readFile(node, 'utf8'), 'updated runtime');
    assert.equal(await readFile(retired, 'utf8'), 'ok');
    assert.equal((await old.ended)[0], 0);
    assert.equal(unrelated.proc.exitCode, null);
    assert.equal(otherApp.proc.exitCode, null);
    assert.deepEqual((await readdir(join(app, 'h'))).sort(), ['node.exe', 'turn-worker.mjs', 'user.txt', 'worker.mjs']);
    assert.equal(await readFile(join(app, 'h', 'user.txt'), 'utf8'), 'preserve');
  }
  await copyFile(process.execPath, node);
  const held = await start(node, 'process.stdin.resume()');
  await writeFile(abort, '');
  await assert.rejects(install(['/S', '/UPDATE']), error => error.code === 2);
  assert.equal(held.proc.exitCode, null);
  assert.ok(existsSync(node), 'failed installation must restore the original executable');
  await rm(abort);
  const stillOpen = await start(main, 'process.stdin.resume()');
  await assert.rejects(install(['/S', '/UPDATE']), error => error.code === 2);
  assert.equal(stillOpen.proc.exitCode, null);
  assert.equal(otherApp.proc.exitCode, null);
  assert.equal(unrelated.proc.exitCode, null);
  assert.equal(held.proc.exitCode, null);
  assert.ok(existsSync(node));
});
