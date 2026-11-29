import { isIP } from 'node:net';

const connectTimeoutSeconds = 8;
const maxAlternateAddresses = 3;
const adapterAddresses = `Get-NetIPConfiguration | Where-Object { $_.NetAdapter.HardwareInterface -and $_.NetAdapter.Status -eq 'Up' } |
  Sort-Object { $_.NetIPv4Interface.InterfaceMetric } |
  ForEach-Object {
    if ($_.IPv4DefaultGateway) { $_.IPv4Address.IPAddress }
    if ($_.IPv6DefaultGateway) { $_.IPv6Address.IPAddress }
  }`;

const quote = value => "'" + value.replaceAll("'", "''") + "'";
const sshConfigOptions = ['configFile', 'identityFile', 'knownHostsFile'];
const acceptedFields = new Set(['host', 'user', 'port', ...sshConfigOptions]);

function sshArguments(options, command) {
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => !acceptedFields.has(key))
    || typeof options.host !== 'string' || (!isIP(options.host) && !/^[a-z0-9_][a-z0-9_.-]{0,252}$/i.test(options.host))
    || (options.user !== undefined && (typeof options.user !== 'string' || !/^[a-z0-9_][a-z0-9_.@-]{0,127}$/i.test(options.user)))
    || (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535))
    || sshConfigOptions.some(key => options[key] !== undefined
      && (typeof options[key] !== 'string' || !options[key].trim() || options[key].length > 4096 || /[\x00-\x1f]/.test(options[key])))
    || typeof command !== 'string' || !command.trim() || command.length > 8000 || command.includes('\0')) {
    throw new Error('SSH 需要有效的主机、远程命令和连接参数。');
  }

  const args = ['-T', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UpdateHostKeys=no', '-o', `ConnectTimeout=${connectTimeoutSeconds}`];
  if (options.configFile) args.push('-F', options.configFile);
  if (options.identityFile) args.push('-o', 'IdentitiesOnly=yes', '-i', options.identityFile);
  if (options.knownHostsFile) {
    // This is one ssh_config value. Escape quote and backslash for OpenSSH's config parser.
    const knownHostsPath = options.knownHostsFile.replaceAll('\\', '/').replaceAll('"', '\\"');
    args.push('-o', `UserKnownHostsFile="${knownHostsPath}"`);
  }
  if (options.user) args.push('-l', options.user);
  if (options.port) args.push('-p', String(options.port));
  return args;
}

function sshCommand(args) {
  return [
    "$PSNativeCommandArgumentPassing = 'Standard'",
    `& ssh.exe ${args.map(quote).join(' ')}`,
    'exit $LASTEXITCODE',
  ].join('\n');
}

function beforeAuthentication(result) {
  return result.exitCode === 255 && !result.timedOut && !result.sandbox?.denied && !result.sandbox?.runnerFailed
    && !result.stdout?.trim()
    && !/^(?:debug[123]: )?(?:Authenticated\b|Authentication succeeded|Sending command:|mux_client_)/m.test(result.stderr || '')
    && /^(?:(?:kex_exchange_identification|banner exchange):.*(?:connection closed|connection reset|connection timed out|operation timed out)|ssh: connect to host .* port \d+: (?:connection timed out|operation timed out|network is unreachable|no route to host|connection reset))/im
      .test(result.stderr || '');
}

export async function runProjectSsh({ options, command, execute, timeoutMs = 120_000, signal }) {
  const args = sshArguments(options, command);
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.floor(deadline - performance.now());
  const target = ['--', options.host, command];
  const run = (script, limit = Number.POSITIVE_INFINITY) => {
    signal.throwIfAborted();
    return execute(script, Math.min(Math.max(1, remaining()), limit));
  };
  const attempt = address => run(sshCommand(['-v', ...(address ? ['-b', address] : []), ...args, ...target]));
  let result = await attempt();
  let attempts = 1;

  if (beforeAuthentication(result) && remaining() >= 1500) {
    const effective = await run(sshCommand(['-G', ...args, '--', options.host]), 3000);
    const settings = new Map((effective.stdout || '').split(/\r?\n/).map(line => line.split(/ (.*)/s, 2)));
    const configuredRoute = ['proxyjump', 'proxycommand', 'bindaddress', 'bindinterface']
      .some(key => settings.has(key) && !/^none$/i.test(settings.get(key)));
    if (effective.exitCode === 0 && !configuredRoute && remaining() >= 1500) {
      const interfaces = await run(adapterAddresses, 4000);
      const family = settings.get('addressfamily');
      const hostFamily = isIP(settings.get('hostname') || options.host);
      const addresses = new Set((interfaces.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(address => {
        const version = isIP(address);
        return version && (!hostFamily || version === hostFamily)
          && (family !== 'inet' || version === 4) && (family !== 'inet6' || version === 6);
      }));
      if (interfaces.exitCode === 0 && !interfaces.sandbox?.denied) {
        for (const address of [...addresses].slice(0, maxAlternateAddresses)) {
          if (!beforeAuthentication(result) || remaining() < 1500) break;
          result = await attempt(address);
          attempts++;
        }
      }
    }
  }

  const stderr = (result.stderr || '').split(/\r?\n/)
    .filter(line => !/^(?:debug[123]:|OpenSSH_|Authenticated to |Transferred: sent |Bytes per second: sent )/i.test(line))
    .join('\n').trim();
  return {
    ...result, stderr,
    ssh: {
      attempts,
      route: attempts > 1 ? 'alternate' : 'system',
      ...(beforeAuthentication(result) && { failurePhase: 'before_authentication' }),
    },
  };
}
