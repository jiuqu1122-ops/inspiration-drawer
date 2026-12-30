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
!include FileFunc.nsh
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
    Call EndHarnessInstall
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
  assert.equal(await readFile(node, 'utf8'), 'not owned', 'an empty extraction must roll back');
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

// Keep the real MUI message loop and progress control, but run no installer
// sections, restart callback, shortcut creation or language registry macros.
test('passive updater shows its own progress window and unattended updates stay silent', {
  skip: process.platform !== 'win32' || (!compiler && !process.env.CI) ? 'requires Windows and Tauri NSIS' : false,
  timeout: 90000,
}, async t => {
  assert.ok(compiler, 'Tauri NSIS compiler not found');
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'drawer-progress-'));
  t.after(async () => {
    assert.ok((await realpath(root)).startsWith(base + sep + 'drawer-progress-'));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const header = fixture.slice(0, fixture.indexOf('; This order matches Tauri'))
    .replace('!include LogicLib.nsh', 'ManifestDPIAware true\nManifestDPIAwareness PerMonitorV2\n!include MUI2.nsh\n!include LogicLib.nsh');
  const icon = fileURLToPath(new URL('../../src-tauri/icons/icon.ico', import.meta.url));
  const pluginDir = plugins || join(dirname(compiler), 'Plugins', 'x86-unicode', 'additional');
  const probe = header + String.raw`
Var PassiveMode
Var UpdateMode
!addplugindir "${pluginDir}"
!define MUI_ICON "${icon}"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!insertmacro MUI_PAGE_WELCOME
Page custom CheckInstalledVersion
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
Function SkipIfPassive
  StrCmp $PassiveMode 1 0 +2
    Abort
FunctionEnd
Function CheckInstalledVersion
  ; As on Tauri's maintenance page, a skipped version still compares as
  ; an upgrade and the passive update skips the entire maintenance UI.
  nsis_tauri_utils::SemverCompare "11.1.22" "11.1.20"
  Pop $R0
  StrCmp $R0 1 +3
    SetErrorLevel 3
    Quit
  Abort
FunctionEnd
Function .onInit
  !insertmacro GetOptionsCall $CMDLINE "/P" $PassiveMode
  IfErrors +2
    StrCpy $PassiveMode 1
  !insertmacro GetOptionsCall $CMDLINE "/UPDATE" $UpdateMode
  IfErrors +2
    StrCpy $UpdateMode 1
  !insertmacro MUI_LANGDLL_DISPLAY
  ; Exercise a lost early handshake without changing production behavior.
  ReadEnvStr $R0 "PROBE_MISSED_GUIINIT"
  StrCmp $R0 "1" 0 +2
    StrCpy $HarnessUpdateWindow ""
FunctionEnd

!macro SampleProgress delay
  Sleep ${'${delay}'}
  SendMessage $0 0x408 0 0 $R1
  SendMessage $mui.InstFilesPage.ProgressBar 0x408 0 0 $R2
  FileWrite $R9 "$R1 $R2$\r$\n"
!macroend

Section
  FileOpen $R9 "$EXEDIR\sample.txt" w
  ; Ignore a concurrent installer, even if it has the same title and class.
  System::Call 'kernel32::GetCurrentProcessId() i.r2'
  StrCpy $0 0
  find_window:
    System::Call 'user32::FindWindowExW(p 0,p r0,w "HarnessUpdateProgress",w "正在更新灵感harness") p.r0'
    StrCmp $0 0 found
    System::Call 'user32::GetWindowThreadProcessId(p r0,*i.r1)'
    StrCmp $1 $2 found find_window
  found:
  IfSilent silent
  System::Call 'user32::GetWindow(p r0,i 4) p.r1'
  System::Call 'user32::IsWindowVisible(p r0) i.r2'
  System::Call 'gdi32::CreateRectRgn(i 0,i 0,i 0,i 0) p.r3'
  System::Call 'user32::GetWindowRgn(p $HWNDPARENT,p r3) i.r4'
  System::Call 'gdi32::DeleteObject(p r3)'
  FileWrite $R9 "$0 $1 $HWNDPARENT $2 $4$\r$\n"
  System::Call '*(i,i,i,i) p.r3'
  System::Call 'user32::GetWindowRect(p r0,p r3)'
  System::Call '*$3(i.r4,i.r5,i.r6,i.r7)'
  System::Free $3
  IntOp $6 $6 - $4
  IntOp $7 $7 - $5
  System::Call 'user32::GetDpiForWindow(p r0) i.r8'
  ; Per-pixel alpha avoids clipping the antialiased corners with a hard region.
  System::Call 'user32::GetWindowLongW(p r0,i -20) i.r2'
  IntOp $2 $2 & 0x80000
  SendMessage $mui.InstFilesPage.ProgressBar 0x407 1 0 $R3
  SendMessage $mui.InstFilesPage.ProgressBar 0x407 0 0 $R4
  FileWrite $R9 "$6 $7 $8 $2 $R3 $R4$\r$\n"
  ${'Nop\n'.repeat(200)}
  !insertmacro SampleProgress 650
  ${'Nop\n'.repeat(500)}
  !insertmacro SampleProgress ${process.env.HARNESS_PROGRESS_SCREENSHOT === '1' ? 5000 : 650}
  ${'Nop\n'.repeat(300)}
  Call CompleteHarnessInstall
  Sleep 150
  SendMessage $0 0x408 0 0 $R1
  FileWrite $R9 "$R1"
  Goto done
  silent:
    System::Call 'user32::IsWindowVisible(p $HWNDPARENT) i.r2'
    FileWrite $R9 "silent $0 $2"
  done:
  FileClose $R9
  SetAutoClose true
SectionEnd
`;
  await writeFile(join(root, 'probe.nsi'), probe);
  const options = { cwd: root, timeout: 20000 };
  await run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', 'probe.nsi'], { ...options, windowsHide: true });
  for (const args of [['/P', '/R', '/UPDATE'], ['/P', '/R', '/UPDATE', '/ARGS'], ['/S', '/R', '/UPDATE'], ['/S', '/UPDATE']]) {
    const theme = process.env.INSPIRATION_UPDATE_THEME || (args[0] === '/P' ? 'light' : 'dark');
    const missed = args.includes('/ARGS');
    await run(join(root, 'probe.exe'), args, { ...options, env: { ...process.env, INSPIRATION_UPDATE_THEME: theme,
      PROBE_MISSED_GUIINIT: missed ? '1' : '0' } });
    const sample = (await readFile(join(root, 'sample.txt'), 'utf8')).trim();
    await unlink(join(root, 'sample.txt'));
    t.diagnostic(args.join(' ') + ': ' + sample.replaceAll(/\s+/g, ' '));
    if (!args.includes('/R')) {
      assert.equal(sample, 'silent 0 0');
      continue;
    }
    const [popup, owner, parent, visible, region, width, height, dpi, layered, low, high, first, pos1, last, pos2, complete] = sample.split(/\s+/).map(Number);
    assert.ok(popup && parent && owner === parent && visible, 'progress popup must belong to this installer');
    assert.equal(region, 1, 'the native window must have a NULLREGION');
    assert.equal(layered, 0x80000, 'the popup needs WS_EX_LAYERED for smooth rounded edges');
    assert.equal(complete, 100, 'completion is announced after install finishes');
    assert.ok(dpi > 0 && Math.abs(width * 96 / dpi - 360) <= 2 && Math.abs(height * 96 / dpi - 108) <= 2);
    assert.ok(high > low && pos2 > pos1 && first >= 0 && first < last && last <= 100);
    for (const [shown, pos] of [[first, pos1], [last, pos2]]) {
      assert.ok(Math.abs(shown - (pos - low) * 100 / (high - low)) <= 3, 'popup must follow MUI control 1004');
    }
  }
});

// Allow only the known Tauri callback, never the generated payload or registry writes.
const onSuccess = [
  'Function .onInstSuccess',
  '  ${If} $PassiveMode = 1',
  '  ${OrIf} ${Silent}',
  '    ${GetOptions} $CMDLINE "/R" $R0',
  '    ${IfNot} ${Errors}',
  '      ${GetOptions} $CMDLINE "/ARGS" $R0',
  '      nsis_tauri_utils::RunAsUser "$INSTDIR\\${MAINBINARYNAME}.exe" "$R0"',
  '    ${EndIf}',
  '  ${EndIf}',
  'FunctionEnd',
].join('\n');

test('shortcut clicks during extraction are blocked and /R starts the completed install once', {
  skip: process.platform !== 'win32' || (!compiler && !process.env.CI) ? 'requires Windows and Tauri NSIS' : false,
  timeout: 90000,
}, async t => {
  const normalize = value => value.replace(/^\s*;.*$/gm, '').replace(/\s+/g, ' ').trim();
  if (template) {
    const actual = template.match(/Function \.onInstSuccess\b[^]*?FunctionEnd/)?.[0];
    assert.equal(normalize(actual || ''), normalize(onSuccess), 'review the Tauri restart callback');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'drawer-restart-'));
  const app = join(root, '灵感 harness');
  const main = join(app, 'inspiration-drawer.exe');
  const launches = join(app, 'launches.txt');
  const marker = join(app, '.inspiration-drawer-post-install');
  t.after(async () => {
    assert.ok((await realpath(root)).startsWith(base + sep + 'drawer-restart-'));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await mkdir(join(app, 'h'), { recursive: true });
  const guard = fileURLToPath(new URL('../../src-tauri/src/install_guard.rs', import.meta.url));
  await writeFile(join(root, 'shortcut.rs'), `
    #![windows_subsystem = "windows"]
    #[path = ${JSON.stringify(guard)}] mod install_guard;
    use std::{env, fs, io::Write};
    fn main() {
        let exe = env::current_exe().unwrap();
        if install_guard::installation_in_progress(&exe) { std::process::exit(73); }
        let dir = exe.parent().unwrap();
        let mut log = fs::OpenOptions::new().create(true).append(true).open(dir.join("launches.txt")).unwrap();
        let complete = dir.join(".inspiration-drawer-post-install").exists()
            && fs::read(dir.join("h/node.exe")).unwrap_or_default() == b"updated runtime";
        writeln!(log, "{} {}", complete, env::args().nth(1).unwrap_or_default()).unwrap();
    }
  `);
  const options = { cwd: root, windowsHide: true, timeout: 30000 };
  await run('rustc', ['--edition=2021', 'shortcut.rs', '-o', main], options);
  const pluginDir = plugins || join(dirname(compiler), 'Plugins', 'x86-unicode', 'additional');
  const probe = fixture.slice(0, fixture.indexOf('AutoCloseWindow true')) + String.raw`
!addplugindir "${pluginDir}"
Var PassiveMode
AutoCloseWindow true
Function .onInit
  StrCpy $INSTDIR "$EXEDIR\灵感 harness"
  IfSilent +2
    StrCpy $PassiveMode 1
  SetSilent silent
FunctionEnd
Section
  StrCmp $PassiveMode 1 0 +2
    SetSilent normal
  SetOutPath "$INSTDIR"
  !insertmacro NSIS_HOOK_PREINSTALL
  IfFileExists "$INSTDIR\h\node.exe" 0 +2
    Abort "old worker path still available"
  ExecWait '"$INSTDIR\inspiration-drawer.exe" --during-media' $0
  IntCmp $0 73 +2
    Abort "early launch"
  IfFileExists "$EXEDIR\abort" 0 +2
    Abort "simulated cancellation"
  File "/oname=h\node.exe" "new-runtime"
  ExecWait '"$INSTDIR\inspiration-drawer.exe" --during-tools' $0
  IntCmp $0 73 +2
    Abort "late launch"
  Call FinishHarnessRuntime
  Call CompleteHarnessInstall
SectionEnd
` + onSuccess;
  await writeFile(join(root, 'probe.nsi'), probe);
  await writeFile(join(root, 'new-runtime'), 'updated runtime');
  await run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', 'probe.nsi'], options);
  for (const name of ['worker.mjs', 'turn-worker.mjs', 'node.exe']) await writeFile(join(app, 'h', name), 'old');
  const install = (...args) => run(join(root, 'probe.exe'), args, options);
  await writeFile(join(root, 'abort'), '');
  await assert.rejects(install('/S', '/R', '/UPDATE', '/ARGS'), error => error.code === 2);
  assert.equal(await readFile(join(app, 'h', 'node.exe'), 'utf8'), 'old');
  assert.ok(!existsSync(marker));
  await rm(join(root, 'abort'));
  await install('/S', '/UPDATE');
  assert.ok(existsSync(marker));
  assert.ok(!existsSync(launches));
  let expected = '';
  for (const mode of ['/S', '/P']) {
    await rm(marker);
    await install(mode, '/R', '/UPDATE', '/ARGS', '--reopened');
    expected += 'true --reopened\n';
    for (let attempt = 0; attempt < 100; attempt++) {
      if (existsSync(launches) && (await readFile(launches, 'utf8')).length >= expected.length) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(await readFile(launches, 'utf8'), expected);
  }
});
