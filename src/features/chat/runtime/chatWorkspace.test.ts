import { expect, it } from 'vitest';
import { isWindowsWorkspaceSandboxUnavailable } from './chatWorkspace';

const aclFailure = 'sandbox-local: windows-acl workspace directory ACL grant failed: '
  + 'SetNamedSecurityInfoW failed (Win32 5): grantWrite. The command did not run; check workspace and temp permissions.';

it('recognizes only Windows workspace failures that confirm the command never ran', () => {
  for (const error of [aclFailure, 'SandboxPreparationError: ' + aclFailure, 'Error: ' + aclFailure,
    'SANDBOX_PREPARATION_FAILED: 无法确认应用临时目录', 'SANDBOX_INVALID_TEMP_ROOT: invalid temporary root',
    'DSH 没能启用 Windows 沙盒，命令未执行。',
    'sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host; ACL restricted-token runner']) {
    expect(isWindowsWorkspaceSandboxUnavailable(error)).toBe(true);
    expect(isWindowsWorkspaceSandboxUnavailable({ error })).toBe(true);
  }
  for (const error of ['SetNamedSecurityInfoW failed (Win32 5): grantWrite', 'sandbox-local: windows-acl access denied',
    'command output: ' + aclFailure, 'NATIVE_EXECUTION_OUTCOME_UNKNOWN: ' + aclFailure, 'failed: SANDBOX_PREPARATION_FAILED']) {
    expect(isWindowsWorkspaceSandboxUnavailable({ error })).toBe(false);
  }
  for (const conflict of [{ exitCode: 1 }, { exitCode: null }, { signal: 9 }, { stdout: aclFailure }, { stderr: aclFailure },
    { dispatched: true }, { outcomeUnknown: true }, { outcome: 'unknown' }, { cancelled: true }, { pending: true },
    { timedOut: true }, { aborted: true }, { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }]) {
    expect(isWindowsWorkspaceSandboxUnavailable({ ...conflict, error: aclFailure })).toBe(false);
  }
});
