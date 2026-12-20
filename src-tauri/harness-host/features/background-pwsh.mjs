import { SandboxPwshExecutor } from '@deepseek-ai/dsh-pwsh-sandbox';

// The DSH runner hides its own window. Also request a hidden PowerShell for
// background tool calls before DSH applies the selected sandbox. Keep the
// original command, streams, job lifetime and interactive terminal untouched.
export default class BackgroundPwshExecutor extends SandboxPwshExecutor {
  argv(spec) {
    // Windows PowerShell 5.1 treats brackets in the startup path as wildcards
    // and can silently start $PWD in System32. Use the OS-assigned directory,
    // never interpolate a project path into the command or change the sandbox.
    const literalCwd = process.platform === 'win32' && /(?:^|[\\/])powershell\.exe$/i.test(this.pwshPath)
      && /[\[\]`]/u.test(spec.workdir);
    const argv = super.argv(literalCwd ? { ...spec,
      command: 'Set-Location -LiteralPath ([Environment]::CurrentDirectory) -ErrorAction Stop; ' + spec.command,
    } : spec);
    if (process.platform === 'win32' && argv.includes('-NonInteractive')) {
      argv.splice(1, 0, '-WindowStyle', 'Hidden');
    }
    return argv;
  }
}
