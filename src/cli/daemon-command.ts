import fsPromises from 'node:fs/promises';
import { legacyDaemons, stopVerifiedLegacyDaemons } from '../daemon/migration.js';
import {
  allowBrowserProtocolRollback,
  readBrowserProtocolRollback,
  revokeBrowserProtocolRollback,
} from '../daemon/browser-protocol-minimum.js';
import { verifyChromeDevtoolsRelayRollback } from '../chrome-devtools-relay.js';
import path from 'node:path';
import { DaemonClient, resolveDaemonPaths } from '../daemon/client.js';
import { runDaemonHost } from '../daemon/host.js';
import { launchDaemonDetached } from '../daemon/launch.js';
import { getDaemonLogPath, secureDaemonDirectory } from '../daemon/paths.js';
import { waitForDaemonReady } from '../daemon/startup-readiness.js';
import { expandHome } from '../env.js';
import { CliUsageError } from './errors.js';
import { isHelpToken } from './help-output.js';

export interface DaemonCliOptions {
  readonly configPath: string;
  // Whether the config path was explicitly provided (flag/env). If false, runtime should
  // treat config as implicit and allow missing files without throwing ENOENT.
  readonly configExplicit?: boolean;
  readonly rootDir?: string;
}

interface DaemonLoggingOptions {
  readonly enabled: boolean;
  readonly logPath?: string;
  readonly logAllServers: boolean;
  readonly serverFilter: Set<string>;
}

// Migration stdout stays machine-readable; ignored stale metadata is reported on stderr.
const reportStale = (notice: string) => console.warn(`[mcporter] ${notice}`);

export async function handleDaemonCli(args: string[], options: DaemonCliOptions): Promise<void> {
  const subcommand = args.shift();
  if (!subcommand || isHelpToken(subcommand) || hasDaemonHelp(args, subcommand)) {
    printDaemonHelp();
    return;
  }

  const client = new DaemonClient({
    configPath: options.configPath,
    configExplicit: options.configExplicit,
    rootDir: options.rootDir,
  });

  if (subcommand === 'relay-rollback') {
    const confirmation = args.shift();
    if (confirmation && args.length === 1 && args[0] === '--revoke') {
      await readBrowserProtocolRollback(confirmation);
      await revokeBrowserProtocolRollback(confirmation);
      console.log('Relay rollback consent revoked. The v3 minimum remains.');
      return;
    }
    if (!confirmation || args.length !== 2 || !args.includes('--allow-v2') || !args.includes('--acknowledge-risk'))
      throw new CliUsageError(
        'Use daemon relay-rollback <confirmation> --allow-v2 --acknowledge-risk, or --revoke. Copy the exact confirmation from the refused call.'
      );
    const state = await readBrowserProtocolRollback(confirmation);
    console.warn(
      `[mcporter] Warning: permitting older Browser Relay Authentication v2 until ${new Date(state.expiresAt).toISOString()} for ${JSON.stringify({ transportUrl: state.transportUrl, owner: state.owner, profile: state.profile, keyId: state.keyId, listener: state.listener, hostOwner: state.hostOwner, browserProfile: state.browserProfile })}. Restore the v3 host as soon as possible.`
    );
    await allowBrowserProtocolRollback(confirmation, verifyChromeDevtoolsRelayRollback);
    console.log(
      'Temporary v2 allowance recorded. The v3 history remains; successful v3 authentication clears the allowance.'
    );
    return;
  }
  if (subcommand === 'migrate') {
    if (args.includes('--stop-legacy')) {
      if (!args.includes('--confirmed-drained'))
        throw new CliUsageError('Drain all legacy clients first, then pass --confirmed-drained.');
      await stopVerifiedLegacyDaemons(reportStale);
      console.log('Daemon directory permissions verified; legacy daemons and observed owned children have retired.');
    } else
      console.log(JSON.stringify((await legacyDaemons(reportStale)).map(({ pid, verified }) => ({ pid, verified }))));
    return;
  }
  if (subcommand === 'start') {
    await handleDaemonStart(args, options, client);
    return;
  }
  if (subcommand === 'status') {
    if (args.includes('--json')) console.log(JSON.stringify(await client.status()));
    else await handleDaemonStatus(client);
    return;
  }
  if (subcommand === 'stop') {
    await client.stop();
    console.log('Daemon stopped (if it was running).');
    return;
  }
  if (subcommand === 'restart') {
    await handleDaemonRestart(args, options, client);
    return;
  }

  throw new CliUsageError(`Unknown daemon subcommand '${subcommand}'.`);
}

function printDaemonHelp(): void {
  console.log(`Usage: mcporter daemon <start|status|stop|restart|migrate|relay-rollback>

Commands:
  start    Start the single-user daemon (configuration views register on demand).
  status   Show whether the daemon is running and which servers are active.
  stop     Shut down the daemon and all managed servers.
  restart  Drain and stop the daemon, then start a fresh instance.
  relay-rollback <confirmation> --allow-v2 --acknowledge-risk | --revoke
           Recheck the exact refused canonical target. Consent expires one hour
           after refusal, or on changed state, v3 recovery, or explicit revocation.
  migrate  Inspect legacy ownership without changing directory permissions.
           --stop-legacy --confirmed-drained upgrades owned legacy 0755 directories
           and retires verified owners (also works when old daemons are already stopped).

Flags:
  --foreground        Run the daemon in the current process (debug only).
  --json              Print machine-readable status.
  --log               Enable bounded operation logging (OS-user .mcporter/daemon/user.log).
  --log-file <path>   Write daemon stdout/stderr to a specific log file.
  --log-servers <csv> Only log call activity for the listed servers (implies --log).`);
}

async function handleDaemonStart(args: string[], options: DaemonCliOptions, client: DaemonClient): Promise<void> {
  const foregroundFlag = consumeFlag(args, '--foreground');
  const isChildLaunch = process.env.MCPORTER_DAEMON_CHILD === '1';
  const foreground = foregroundFlag || isChildLaunch;

  const paths = resolveDaemonPaths(options.configPath);
  const socketPath = paths.socketPath;
  const metadataPath = paths.metadataPath;
  await secureDaemonDirectory();
  const logging = await resolveDaemonLoggingOptions(args, paths.key);

  if (foreground) {
    await runDaemonHost({
      socketPath,
      metadataPath,
      configPath: options.configPath,
      configExplicit: options.configExplicit,
      rootDir: options.rootDir,
      logPath: logging.enabled ? logging.logPath : undefined,
      logServers: logging.serverFilter,
      logAllServers: logging.logAllServers,
    });
    return;
  }

  const existing = await client.status();
  if (existing) {
    console.log(`Daemon already running (pid ${existing.pid}).`);
    return;
  }

  const forwardedArgs: string[] = [];
  if (logging.enabled && logging.logPath) {
    forwardedArgs.push('--log-file', logging.logPath);
  }
  if (logging.serverFilter.size > 0) {
    forwardedArgs.push('--log-servers', Array.from(logging.serverFilter).join(','));
  }

  await launchDaemonDetached({
    configPath: options.configPath,
    configExplicit: options.configExplicit,
    rootDir: options.rootDir,
    metadataPath,
    socketPath,
    extraArgs: forwardedArgs,
  });
  await waitForDaemonReady((timeoutMs) => client.status(timeoutMs));
  console.log('Single-user daemon started.');
}

async function handleDaemonRestart(args: string[], options: DaemonCliOptions, client: DaemonClient): Promise<void> {
  await client.stop();
  console.log('Daemon stopped (if it was running).');

  const stopped = await waitFor(
    async () => {
      const status = await client.status();
      return status ? null : true;
    },
    5_000,
    100
  );
  if (!stopped) {
    throw new Error('Daemon did not stop before restart could begin.');
  }

  await handleDaemonStart(args, options, client);
}

async function handleDaemonStatus(client: DaemonClient): Promise<void> {
  const status = await client.status();
  if (!status) {
    console.log('Daemon is not running.');
    return;
  }
  console.log(`Daemon pid ${status.pid} — socket: ${status.socketPath}`);
  if (status.logPath) {
    console.log(`Log file: ${status.logPath}`);
  }
  if (status.servers.length === 0) {
    console.log('No keep-alive servers registered.');
    return;
  }
  status.servers.forEach((server) => {
    const state = server.connected ? 'connected' : 'idle';
    const lastUsed = server.lastUsedAt ? ` (last used ${new Date(server.lastUsedAt).toISOString()})` : '';
    console.log(`- ${server.name}: ${state}${lastUsed}`);
    if (server.chromeDevtoolsRelay) {
      const relay = server.chromeDevtoolsRelay;
      const endpoint = relay.endpoint ? ` endpoint=${relay.endpoint}` : '';
      const probe =
        relay.probeDurationMs === undefined
          ? ''
          : ` probe=${relay.probeStatus ?? 'no-status'}/${relay.probeDurationMs}ms`;
      console.log(
        `  chrome relay: route=${relay.route} policy=${relay.policy} reason=${relay.reason}${endpoint}${probe}`
      );
    }
  });
}

function consumeFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index === -1) {
    return false;
  }
  args.splice(index, 1);
  return true;
}

function consumeValueFlag(args: string[], flag: string, requireValue = true): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  if (index + 1 >= args.length) {
    if (!requireValue) {
      return undefined;
    }
    throw new CliUsageError(`Flag '${flag}' requires a value.`);
  }
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
}

function consumeDaemonLoggingFlags(
  args: string[],
  requireValues = true
): { logFlag: boolean; logFileValue: string | undefined; logServersValue: string | undefined } {
  const logFlag = consumeFlag(args, '--log');
  const logFileValue = consumeValueFlag(args, '--log-file', requireValues);
  const logServersValue = consumeValueFlag(args, '--log-servers', requireValues);
  return { logFlag, logFileValue, logServersValue };
}

function hasDaemonHelp(args: string[], subcommand: string): boolean {
  if (subcommand !== 'start' && subcommand !== 'restart') {
    return args.some(isHelpToken);
  }
  const remaining = [...args];
  consumeFlag(remaining, '--foreground');
  consumeDaemonLoggingFlags(remaining, false);
  return remaining.some(isHelpToken);
}

async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs: number, intervalMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) {
      return result;
    }
    await delay(intervalMs);
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function resolveDaemonLoggingOptions(args: string[], configKey: string): Promise<DaemonLoggingOptions> {
  const { logFlag, logFileValue, logServersValue } = consumeDaemonLoggingFlags(args);
  const envLogEnabled = process.env.MCPORTER_DAEMON_LOG === '1';
  const envLogPath = process.env.MCPORTER_DAEMON_LOG_PATH;
  const envLogServers = process.env.MCPORTER_DAEMON_LOG_SERVERS;
  const serverFilter = parseServerList(logServersValue ?? envLogServers);
  const explicitServerLogging = serverFilter.size > 0;
  const resolvedFileFlag = logFileValue ? path.resolve(expandHome(logFileValue)) : undefined;
  const resolvedEnvFile = envLogPath ? path.resolve(expandHome(envLogPath)) : undefined;
  const enabled =
    logFlag || Boolean(resolvedFileFlag) || envLogEnabled || Boolean(resolvedEnvFile) || explicitServerLogging;
  if (!enabled) {
    return {
      enabled: false,
      logPath: undefined,
      logAllServers: false,
      serverFilter,
    };
  }
  const logPath = resolvedFileFlag ?? resolvedEnvFile ?? getDaemonLogPath(configKey);
  await fsPromises.mkdir(path.dirname(logPath), { recursive: true });
  return {
    enabled: true,
    logPath,
    logAllServers: serverFilter.size === 0,
    serverFilter,
  };
}

function parseServerList(value: string | undefined): Set<string> {
  if (!value) {
    return new Set();
  }
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return new Set(entries);
}
