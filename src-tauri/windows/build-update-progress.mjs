import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

// NSIS loads x86 Unicode plug-ins even when the app being installed is x64.
// Build in makensis's own work directory so parallel installer fixtures are isolated.
const vswhere = join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
const vs = execFileSync(vswhere, [
  '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
  '-property', 'installationPath', '-utf8',
], { encoding: 'utf8', windowsHide: true }).trim();
if (!vs) throw Error('The installer needs MSVC x86/x64 build tools');
const cwd = join(process.cwd(), 'harness-plugins');
mkdirSync(cwd, { recursive: true });
execFileSync(process.env.ComSpec, ['/d', '/s', '/c',
  'call "%VC_ENV%" x86 >nul && cl /nologo /utf-8 /std:c++17 /O1 /MT /LD /W4 /WX /EHsc ' +
  '/I"%NSIS_API%" "%PROGRESS_CPP%" /link /OUT:HarnessProgress.dll user32.lib gdi32.lib gdiplus.lib advapi32.lib comctl32.lib',
], {
  cwd, stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: true,
  env: {
    ...process.env,
    VC_ENV: join(vs, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat'),
    NSIS_API: join(process.argv[2], 'Examples', 'Plugin', 'nsis'),
    PROGRESS_CPP: join(import.meta.dirname, 'update-progress.cpp'),
  },
});
