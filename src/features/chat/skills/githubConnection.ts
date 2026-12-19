import { githubSkillRequest } from './githubSkillClient';

export type GithubConnectionStatus = {
  connected: boolean;
  configured: boolean;
  managed: boolean;
  login?: string | null;
  clientId?: string | null;
};
type DeviceSession = {
  sessionId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
};
type DevicePoll = { status: 'pending' | 'slow_down' | 'connected'; interval: number; login?: string | null };
export type GithubDevicePrompt = { userCode: string; expiresAt: number };
export const githubVerificationUrl = 'https://github.com/login/device';
export const isGithubClientId = (id: string) => /^(?:[a-fA-F0-9]{20}|Ov[a-zA-Z0-9]{18})$/.test(id);

function waitForPoll(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

// Only the native client holds the device code and access token.
export async function connectGithub(
  clientId: string | undefined, signal: AbortSignal, showCode: (prompt: GithubDevicePrompt) => void,
) {
  if (clientId !== undefined && !isGithubClientId(clientId)) throw new Error('请输入有效的 OAuth App Client ID。');
  const session = await githubSkillRequest<DeviceSession>({
    operation: 'github_start', ...(clientId && { client_id: clientId }),
  }, signal);
  const session_id = session.sessionId;
  // Invalidate the native session immediately, even during a slow token exchange.
  const cancel = () => { void githubSkillRequest({ operation: 'github_cancel', session_id }).catch(() => {}); };
  if (signal.aborted) { cancel(); return; }
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (session.verificationUri !== githubVerificationUrl) throw new Error('GitHub 授权地址异常，已停止连接。');
    const expiresAt = Date.now() + session.expiresIn * 1000;
    showCode({ userCode: session.userCode, expiresAt });
    let interval = session.interval;
    while (!signal.aborted) {
      await waitForPoll(Math.min(Math.max(1, interval) * 1000, expiresAt - Date.now()), signal);
      if (signal.aborted) return;
      if (Date.now() >= expiresAt) throw new Error('设备验证码已过期，请重新连接。');
      const result = await githubSkillRequest<DevicePoll>({ operation: 'github_poll', session_id }, signal);
      if (result.status === 'connected') return result;
      interval = result.interval;
    }
  } catch (cause) {
    if (!signal.aborted) cancel();
    throw cause;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
