import { SandboxPwshExecutor } from '@deepseek-ai/dsh-pwsh-sandbox';

// The DSH runner hides its own window. Also request a hidden PowerShell for
// background tool calls before DSH applies the selected sandbox. Keep the
// original command, streams, job lifetime and interactive terminal untouched.
export default class BackgroundPwshExecutor extends SandboxPwshExecutor {
  argv(spec) {
    const argv = super.argv(spec);
    if (process.platform === 'win32' && argv.includes('-NonInteractive')) {
      argv.splice(1, 0, '-WindowStyle', 'Hidden');
    }
    return argv;
  }
}
