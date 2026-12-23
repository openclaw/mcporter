import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CliUsageError } from '../src/cli/errors.js';

const stopMock = vi.fn();
const statusMock = vi.fn();
const mkdirMock = vi.fn();
const launchDaemonDetachedMock = vi.fn();
const runDaemonHostMock = vi.fn();
const createRuntimeMock = vi.fn();
const isKeepAliveServerMock = vi.fn(() => true);
const DaemonClientMock = vi.fn();
const waitForDaemonReadyMock = vi.fn();
const secureDaemonDirectoryMock = vi.fn();
const legacyDaemonsMock = vi.fn();
const stopVerifiedLegacyDaemonsMock = vi.fn();

vi.mock('node:fs/promises', () => ({
  default: { mkdir: mkdirMock },
  mkdir: mkdirMock,
}));

vi.mock('../src/daemon/migration.js', () => ({
  legacyDaemons: legacyDaemonsMock,
  stopVerifiedLegacyDaemons: stopVerifiedLegacyDaemonsMock,
}));

vi.mock('../src/daemon/client.js', () => ({
  DaemonClient: DaemonClientMock,
  resolveDaemonPaths: vi.fn(() => ({
    key: 'abc123',
    socketPath: '/tmp/socket',
    metadataPath: '/tmp/meta',
  })),
}));

vi.mock('../src/daemon/launch.js', () => ({
  launchDaemonDetached: launchDaemonDetachedMock,
}));

vi.mock('../src/daemon/host.js', () => ({
  runDaemonHost: runDaemonHostMock,
}));

vi.mock('../src/daemon/paths.js', () => ({
  getDaemonLogPath: vi.fn(() => '/tmp/mock-daemon.log'),
  secureDaemonDirectory: secureDaemonDirectoryMock,
}));

vi.mock('../src/daemon/startup-readiness.js', () => ({
  waitForDaemonReady: (...args: unknown[]) => waitForDaemonReadyMock(...args),
}));

vi.mock('../src/env.js', () => ({
  expandHome: (value: string) => value,
}));

vi.mock('../src/runtime.js', () => ({
  createRuntime: (...args: Parameters<typeof createRuntimeMock>) => createRuntimeMock(...args),
}));

vi.mock('../src/lifecycle.js', () => ({
  isKeepAliveServer: (...args: Parameters<typeof isKeepAliveServerMock>) => isKeepAliveServerMock(...args),
}));

const { handleDaemonCli } = await import('../src/cli/daemon-command.js');

describe('daemon CLI restart', () => {
  beforeEach(() => {
    stopMock.mockReset();
    statusMock.mockReset();
    mkdirMock.mockReset();
    launchDaemonDetachedMock.mockReset();
    runDaemonHostMock.mockReset();
    createRuntimeMock.mockReset();
    isKeepAliveServerMock.mockReset();
    DaemonClientMock.mockReset();
    waitForDaemonReadyMock.mockReset();
    secureDaemonDirectoryMock.mockReset().mockResolvedValue(undefined);
    legacyDaemonsMock.mockReset().mockResolvedValue([]);
    stopVerifiedLegacyDaemonsMock.mockReset().mockResolvedValue(undefined);
    waitForDaemonReadyMock.mockImplementation(async (probe: (timeoutMs: number) => Promise<unknown>) => {
      return (await probe(100)) ?? (await probe(100));
    });
    DaemonClientMock.mockImplementation(function MockDaemonClient() {
      return {
        stop: stopMock,
        status: statusMock,
        statusForStart: statusMock,
      };
    });
    stopMock.mockResolvedValue(undefined);

    const closeMock = vi.fn().mockResolvedValue(undefined);
    createRuntimeMock.mockResolvedValue({
      getDefinitions: () => [{ name: 'daemon-e2e', lifecycle: 'keep-alive' }],
      close: closeMock,
    });
    isKeepAliveServerMock.mockReturnValue(true);
    mkdirMock.mockResolvedValue(undefined);
  });

  it.each([
    ...['start', 'status', 'stop', 'restart', 'migrate'].flatMap((command) =>
      ['--help', '-h', 'help'].map((help) => [[command, help]])
    ),
    [['-h']],
    [['restart', '--log-file', './daemon.log', '--help']],
    [['restart', '--log-file', 'help', '--help']],
    [['start', '--log-servers', '--help', '-h']],
    [['start', '--help', '--log-file']],
    [['restart', '--log-file', '--help']],
    [['start', '--log-servers', '-h']],
    [['migrate', '--stop-legacy', '--confirmed-drained', '--help']],
  ])('prints help without client or lifecycle effects for %j', async (args) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleDaemonCli(args, { configPath: '/tmp/config.json', configExplicit: true });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Usage: mcporter daemon'));
      expect(DaemonClientMock).not.toHaveBeenCalled();
      expect(stopMock).not.toHaveBeenCalled();
      expect(statusMock).not.toHaveBeenCalled();
      expect(mkdirMock).not.toHaveBeenCalled();
      expect(secureDaemonDirectoryMock).not.toHaveBeenCalled();
      expect(launchDaemonDetachedMock).not.toHaveBeenCalled();
      expect(runDaemonHostMock).not.toHaveBeenCalled();
      expect(legacyDaemonsMock).not.toHaveBeenCalled();
      expect(stopVerifiedLegacyDaemonsMock).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it.each(
    ['start', 'restart'].flatMap((command) =>
      ['--log-file', '--log-servers'].flatMap((flag) =>
        ['help', '-h', '--help'].map((value) => ({ command, flag, value }))
      )
    )
  )('$command treats $flag $value as a logging value', async ({ command, flag, value }) => {
    statusMock.mockResolvedValue(null);

    await handleDaemonCli([command, '--foreground', `${flag}=${value}`], {
      configPath: '/tmp/config.json',
      configExplicit: true,
    });

    expect(runDaemonHostMock).toHaveBeenCalledWith(
      expect.objectContaining({
        logPath: flag === '--log-file' ? path.resolve(value) : '/tmp/mock-daemon.log',
        logServers: new Set(flag === '--log-servers' ? [value] : []),
        logAllServers: flag === '--log-file',
      })
    );
    expect(stopMock).toHaveBeenCalledTimes(command === 'restart' ? 1 : 0);
  });

  it('stops the daemon and launches a fresh instance while honoring log flags', async () => {
    statusMock
      .mockResolvedValueOnce(null) // restart wait sees daemon already stopped
      .mockResolvedValueOnce(null) // handleDaemonStart: no existing daemon
      .mockResolvedValueOnce(null) // waitFor: daemon not ready yet
      .mockResolvedValueOnce({ pid: 420, socketPath: '/tmp/socket', servers: [], logPath: '/tmp/mock-daemon.log' });

    await handleDaemonCli(['restart', '--log'], { configPath: '/tmp/config.json', configExplicit: true });

    expect(stopMock).toHaveBeenCalledTimes(1);
    expect(launchDaemonDetachedMock).toHaveBeenCalledWith({
      configPath: '/tmp/config.json',
      configExplicit: true,
      rootDir: undefined,
      metadataPath: '/tmp/meta',
      socketPath: '/tmp/socket',
      extraArgs: ['--log-file', '/tmp/mock-daemon.log'],
    });
  });

  it('uses implicit config when no explicit path is provided, avoiding ENOENT', async () => {
    statusMock
      .mockResolvedValueOnce(null) // restart wait sees daemon already stopped
      .mockResolvedValueOnce(null) // handleDaemonStart: no existing daemon
      .mockResolvedValueOnce({ pid: 321, socketPath: '/tmp/socket', servers: [], logPath: undefined }); // waitFor ready

    await handleDaemonCli(['restart'], { configPath: '/tmp/config.json', configExplicit: false });

    expect(createRuntimeMock).not.toHaveBeenCalled();
    expect(launchDaemonDetachedMock).toHaveBeenCalledOnce();
  });

  it('prints help, rejects unknown commands, and stops directly', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleDaemonCli([], { configPath: '/tmp/config.json' });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Usage: mcporter daemon'));
      await expect(handleDaemonCli(['unknown'], { configPath: '/tmp/config.json' })).rejects.toThrow(
        "Unknown daemon subcommand 'unknown'"
      );
      await expect(handleDaemonCli(['unknown'], { configPath: '/tmp/config.json' })).rejects.toThrow(CliUsageError);
      await handleDaemonCli(['stop'], { configPath: '/tmp/config.json' });
      expect(stopMock).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith('Daemon stopped (if it was running).');
    } finally {
      log.mockRestore();
    }
  });

  it('renders stopped, empty, and active status details', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      statusMock.mockResolvedValueOnce(null);
      await handleDaemonCli(['status'], { configPath: '/tmp/config.json' });
      expect(log).toHaveBeenCalledWith('Daemon is not running.');

      statusMock.mockResolvedValueOnce({
        pid: 7,
        socketPath: '/tmp/socket',
        logPath: '/tmp/daemon.log',
        servers: [],
      });
      await handleDaemonCli(['status'], { configPath: '/tmp/config.json' });
      expect(log).toHaveBeenCalledWith('Log file: /tmp/daemon.log');
      expect(log).toHaveBeenCalledWith('No keep-alive servers registered.');

      statusMock.mockResolvedValueOnce({
        pid: 8,
        socketPath: '/tmp/socket',
        servers: [
          {
            name: 'active',
            connected: true,
            lastUsedAt: 0,
            chromeDevtoolsRelay: {
              route: 'relay',
              reason: 'success',
              policy: 'require',
              endpoint: 'ws://127.0.0.1:18799/cdp',
              probeDurationMs: 14,
              probeStatus: 200,
            },
          },
          { name: 'idle', connected: false, lastUsedAt: Date.UTC(2026, 0, 2) },
        ],
      });
      await handleDaemonCli(['status'], { configPath: '/tmp/config.json' });
      expect(log).toHaveBeenCalledWith('- active: connected');
      expect(log).toHaveBeenCalledWith(
        '  chrome relay: route=relay policy=require reason=success endpoint=ws://127.0.0.1:18799/cdp probe=200/14ms'
      );
      expect(log).toHaveBeenCalledWith('- idle: idle (last used 2026-01-02T00:00:00.000Z)');
    } finally {
      log.mockRestore();
    }
  });

  it('runs foreground with parsed server logging options', async () => {
    await handleDaemonCli(['start', '--foreground', '--log-servers', ' alpha, beta,alpha '], {
      configPath: '/tmp/config.json',
      configExplicit: true,
      rootDir: '/tmp/root',
    });

    expect(mkdirMock).toHaveBeenCalled();
    expect(runDaemonHostMock).toHaveBeenCalledWith({
      socketPath: '/tmp/socket',
      metadataPath: '/tmp/meta',
      configPath: '/tmp/config.json',
      configExplicit: true,
      rootDir: '/tmp/root',
      logPath: '/tmp/mock-daemon.log',
      logServers: new Set(['alpha', 'beta']),
      logAllServers: false,
    });
    expect(launchDaemonDetachedMock).not.toHaveBeenCalled();
  });

  it('reports an already running daemon without launching another', async () => {
    statusMock.mockResolvedValue({ pid: 99, servers: [], socketPath: '/tmp/socket' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleDaemonCli(['start'], { configPath: '/tmp/config.json' });
      expect(launchDaemonDetachedMock).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('Daemon already running (pid 99).');
    } finally {
      log.mockRestore();
    }
  });

  it('forwards an explicit log file and reports successful background startup', async () => {
    statusMock.mockResolvedValueOnce(null).mockResolvedValueOnce({ pid: 10, servers: [], socketPath: '/tmp/socket' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleDaemonCli(['start', '--log-file', './daemon.log'], { configPath: '/tmp/config.json' });
      expect(launchDaemonDetachedMock).toHaveBeenCalledWith(
        expect.objectContaining({ extraArgs: ['--log-file', expect.stringMatching(/daemon\.log$/u)] })
      );
      expect(waitForDaemonReadyMock).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith('Single-user daemon started.');
    } finally {
      log.mockRestore();
    }
  });

  it('rejects value flags without values', async () => {
    await expect(handleDaemonCli(['start', '--log-file'], { configPath: '/tmp/config.json' })).rejects.toThrow(
      "Flag '--log-file' requires a value"
    );
    await expect(handleDaemonCli(['start', '--log-file'], { configPath: '/tmp/config.json' })).rejects.toThrow(
      CliUsageError
    );
  });

  it('reports ignored stale legacy metadata on stderr and keeps migrate stdout machine-readable', async () => {
    legacyDaemonsMock.mockImplementation(async (onStale?: (notice: string) => void) => {
      onStale?.('Ignoring stale legacy daemon metadata a.json');
      return [{ pid: 7, socketPath: '/tmp/daemon-b.sock', verified: false }];
    });
    stopVerifiedLegacyDaemonsMock.mockImplementation(async (onStale?: (notice: string) => void) => {
      onStale?.('Ignoring stale legacy daemon metadata c.json');
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await handleDaemonCli(['migrate'], { configPath: '/tmp/config.json' });
      expect(log.mock.calls).toEqual([['[{"pid":7,"verified":false}]']]);
      expect(warn).toHaveBeenCalledWith('[mcporter] Ignoring stale legacy daemon metadata a.json');
      await handleDaemonCli(['migrate', '--stop-legacy', '--confirmed-drained'], { configPath: '/tmp/config.json' });
      expect(warn).toHaveBeenCalledWith('[mcporter] Ignoring stale legacy daemon metadata c.json');
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('reports a legacy stop without the drain confirmation as a usage error', async () => {
    await expect(handleDaemonCli(['migrate', '--stop-legacy'], { configPath: '/tmp/config.json' })).rejects.toThrow(
      new CliUsageError('Drain all legacy clients first, then pass --confirmed-drained.')
    );
  });
});
