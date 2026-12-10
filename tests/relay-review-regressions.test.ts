import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRelayFixture } from './helpers/chrome-relay.js';
import { privateFixtureDirectory, removePrivateFixtureDirectory } from './helpers/private-directory.js';
import { connectChromeDevtoolsRelay } from '../src/chrome-devtools-relay-client.js';
import { deriveBrowserRelayKeyId } from '../src/browser-relay-auth-v2.js';
import {
  chromeDevtoolsRelayEnvironmentKeys,
  resolveChromeDevtoolsRelayRuntimeIdentity,
  rewriteChromeDevtoolsArgsForRelay,
} from '../src/chrome-devtools-relay.js';
import { handleDaemonCli } from '../src/cli/daemon-command.js';
import * as browserOwner from '../src/daemon/browser-owner.js';
import {
  browserProtocolAlias,
  BrowserProtocolMinimumError,
  retainBrowserProtocolMinimum,
  allowBrowserProtocolRollback,
  matchesBrowserProtocolRollback,
} from '../src/daemon/browser-protocol-minimum.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each(['missing-cli', 'broken-cli', 'older-cli', 'v3-cli'] as const)(
  'reads benign browser data through a URL-only different-port tunnel with %s',
  async (mode) => {
    const relay = await createRelayFixture(mode === 'v3-cli' ? 3 : 2);
    const state = await privateFixtureDirectory('relay-review-state-');
    vi.stubEnv('MCPORTER_DAEMON_DIR', state);
    const upstreamUrl = new URL(relay.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_URL!);
    const sockets = new Set<net.Socket>();
    const tunnel = net.createServer((downstream) => {
      const upstream = net.connect(Number(upstreamUrl.port), '127.0.0.1');
      for (const socket of [upstream, downstream]) {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
      }
      downstream.pipe(upstream).pipe(downstream);
    });
    await new Promise<void>((resolve) => tunnel.listen(0, '127.0.0.1', resolve));
    const env = {
      OPENCLAW_OAUTH_DIR: relay.directory,
      MCPORTER_CHROME_DEVTOOLS_RELAY_URL: `http://127.0.0.1:${(tunnel.address() as net.AddressInfo).port}`,
    };
    let browserData: unknown;
    let proxy: Awaited<ReturnType<typeof rewriteChromeDevtoolsArgsForRelay>>['proxy'];
    try {
      const result = await rewriteChromeDevtoolsArgsForRelay('npx', ['chrome-devtools-mcp', '--autoConnect'], env, {
        discovery: { platform: 'linux' },
        discover: async ({ args }) =>
          mode === 'missing-cli'
            ? { kind: 'unavailable' }
            : mode === 'broken-cli'
              ? { kind: 'nonzero' }
              : mode === 'older-cli' && args.includes('--auth-version')
                ? { kind: 'unsupported-auth-version' }
                : {
                    kind: 'success',
                    stdout: Buffer.from(relay.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR!),
                  },
        connect: async (baseUrl, credential, timeoutMs, protocol) => {
          expect(protocol).toEqual(
            mode === 'v3-cli' ? { version: 3, audience: `relay:${upstreamUrl.port}` } : { version: 2 }
          );
          const list = await connectChromeDevtoolsRelay({
            baseUrl,
            credential,
            timeoutMs,
            protocol,
            flow: 'json-list',
          });
          expect(list.reason).toBe('success');
          browserData = list.json;
          return connectChromeDevtoolsRelay({ baseUrl, credential, timeoutMs, protocol });
        },
      });
      proxy = result.proxy;
      expect(result.applied).toBe(true);
      expect(browserData).toEqual([{ id: 'target-1', url: 'about:blank' }]);
    } finally {
      await proxy?.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => tunnel.close(() => resolve()));
      await relay.close();
      await removePrivateFixtureDirectory(relay.directory);
      await removePrivateFixtureDirectory(state);
    }
  }
);

it.skipIf(process.platform === 'win32')(
  'revalidates actual older CLI evidence before approving canonical rollback',
  async () => {
    const relay = await createRelayFixture();
    const state = await privateFixtureDirectory('relay-review-cli-');
    vi.stubEnv('MCPORTER_DAEMON_DIR', state);
    const legacy = JSON.parse(relay.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR!);
    const port = new URL(legacy.browserUrl).port;
    const modern = {
      ...legacy,
      schemaVersion: 1,
      owner: '2'.repeat(64),
      profile: 'chrome',
      minimumAuthVersion: 2,
      auth: {
        ...legacy.auth,
        version: 3,
        audience: `relay:${port}`,
        challengeUrl: `${legacy.browserUrl}/_openclaw/relay/auth/v3/challenge`,
        completeUrl: `${legacy.browserUrl}/_openclaw/relay/auth/v3/complete`,
      },
    };
    const executable = path.join(state, 'openclaw');
    const env = {
      OPENCLAW_OAUTH_DIR: relay.directory,
      MCPORTER_CHROME_DEVTOOLS_RELAY_URL: legacy.browserUrl as string,
      PATH: state,
    };
    const writeCli = async (old: boolean) =>
      fs.writeFile(
        executable,
        `#!${process.execPath}\nif (${old} && process.argv.includes('--auth-version')) { process.stderr.write("error: unknown option '--auth-version'\\n"); process.exit(1); } process.stdout.write(${JSON.stringify(JSON.stringify(old ? legacy : modern))});\n`,
        { mode: 0o700 }
      );
    const canonical = vi
      .spyOn(browserOwner, 'canonicalChromeDefinitions')
      .mockResolvedValue([{ ...relay.definition, env }]);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let proxy: Awaited<ReturnType<typeof rewriteChromeDevtoolsArgsForRelay>>['proxy'];
    try {
      await writeCli(false);
      await rewriteChromeDevtoolsArgsForRelay('npx', ['chrome-devtools-mcp', '--autoConnect'], env, {
        connect: async () => ({ reason: 'unsupported-auth', durationMs: 0 }),
      });
      await fs.writeFile(executable, `#!${process.execPath}\nprocess.exit(127);\n`, { mode: 0o700 });
      const blockedConnect =
        vi.fn<NonNullable<import('../src/chrome-devtools-relay.js').ChromeDevtoolsRelayProbeOptions['connect']>>();
      await expect(
        rewriteChromeDevtoolsArgsForRelay(
          'npx',
          ['chrome-devtools-mcp', '--autoConnect'],
          { ...env, MCPORTER_CHROME_DEVTOOLS_RELAY_POLICY: 'require' },
          { connect: blockedConnect }
        )
      ).rejects.toMatchObject({ code: 'relay_discovery_failed', decision: { reason: 'discovery-nonzero' } });
      expect(blockedConnect).not.toHaveBeenCalled();
      await writeCli(true);
      const rejected = await rewriteChromeDevtoolsArgsForRelay(
        'npx',
        ['chrome-devtools-mcp', '--autoConnect'],
        env
      ).catch((error: unknown) => error);
      expect(rejected).toBeInstanceOf(BrowserProtocolMinimumError);
      const confirmation = (rejected as BrowserProtocolMinimumError).rollback!.confirmation;
      const options = { configPath: path.join(state, 'unused.json') };
      await handleDaemonCli(['relay-rollback', confirmation, '--allow-v2', '--acknowledge-risk'], options);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(legacy.browserUrl));
      const connected = await rewriteChromeDevtoolsArgsForRelay('npx', ['chrome-devtools-mcp', '--autoConnect'], env);
      proxy = connected.proxy;
      expect(connected.applied).toBe(true);
      await proxy?.close();
      proxy = undefined;
      await writeCli(false);
      await expect(
        handleDaemonCli(['relay-rollback', confirmation, '--allow-v2', '--acknowledge-risk'], options)
      ).rejects.toThrow('not positively identified');
    } finally {
      await proxy?.close();
      canonical.mockRestore();
      warning.mockRestore();
      log.mockRestore();
      await relay.close();
      await removePrivateFixtureDirectory(relay.directory);
      await removePrivateFixtureDirectory(state);
    }
  }
);

it.each([true, false])(
  'keeps URL-only v2 ownership stable when optional discovery drops out (matching endpoint=%s)',
  async (matching) => {
    const relay = await createRelayFixture();
    const directory = await privateFixtureDirectory('relay-review-identity-');
    vi.stubEnv('MCPORTER_DAEMON_DIR', directory);
    const env = {
      OPENCLAW_OAUTH_DIR: relay.directory,
      MCPORTER_CHROME_DEVTOOLS_RELAY_URL: matching
        ? relay.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_URL!
        : 'http://127.0.0.1:1',
    };
    const definition = { ...relay.definition, env };
    const keys = chromeDevtoolsRelayEnvironmentKeys([definition], env);
    try {
      const before = await resolveChromeDevtoolsRelayRuntimeIdentity(keys, env, {
        discovery: { platform: 'linux' },
        discover: async ({ args }) =>
          args.includes('--auth-version')
            ? { kind: 'unsupported-auth-version' }
            : {
                kind: 'success',
                stdout: Buffer.from(relay.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR!),
              },
      });
      const after = await resolveChromeDevtoolsRelayRuntimeIdentity(keys, env, {
        discovery: { platform: 'linux' },
        discover: async () => ({ kind: 'nonzero' }),
      });
      expect(after.hash).toBe(before.hash);
      expect(before.target?.protocol.version).toBe(matching ? 2 : undefined);
      expect(after.target).toBeUndefined();
    } finally {
      await relay.close();
      await Promise.all([removePrivateFixtureDirectory(relay.directory), removePrivateFixtureDirectory(directory)]);
    }
  }
);

it('rechecks a URL-only minimum raised while discovery is pending', async () => {
  const directory = await privateFixtureDirectory('relay-review-race-');
  vi.stubEnv('MCPORTER_DAEMON_DIR', directory);
  const key = 'a'.repeat(64);
  const keyId = deriveBrowserRelayKeyId(Buffer.from(key, 'hex'));
  const connect =
    vi.fn<NonNullable<import('../src/chrome-devtools-relay.js').ChromeDevtoolsRelayProbeOptions['connect']>>();
  try {
    await expect(
      rewriteChromeDevtoolsArgsForRelay(
        'npx',
        ['chrome-devtools-mcp', '--autoConnect'],
        { MCPORTER_CHROME_DEVTOOLS_RELAY_URL: 'http://127.0.0.1:29998' },
        {
          readToken: () => key,
          discovery: { platform: 'linux' },
          discover: async () => {
            await retainBrowserProtocolMinimum([browserProtocolAlias(['credential-key', keyId])], 3);
            return { kind: 'nonzero' };
          },
          connect,
        }
      )
    ).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await removePrivateFixtureDirectory(directory);
  }
});

it('refuses the same pinned host after its listener and transport move', async () => {
  const modern = await createRelayFixture(3);
  const older = await createRelayFixture(2);
  const state = await privateFixtureDirectory('relay-review-move-');
  vi.stubEnv('MCPORTER_DAEMON_DIR', state);
  const env = {
    OPENCLAW_OAUTH_DIR: modern.directory,
    MCPORTER_CHROME_DEVTOOLS_RELAY_URL: modern.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_URL!,
  };
  const args = ['chrome-devtools-mcp', '--autoConnect'];
  let proxy: Awaited<ReturnType<typeof rewriteChromeDevtoolsArgsForRelay>>['proxy'];
  try {
    const pinned = await rewriteChromeDevtoolsArgsForRelay('npx', args, env, {
      discovery: { platform: 'linux' },
      discover: async () => ({
        kind: 'success',
        stdout: Buffer.from(modern.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR!),
      }),
    });
    proxy = pinned.proxy;
    expect(pinned.applied).toBe(true);
    await proxy?.close();
    proxy = undefined;
    const connect = vi.fn<
      NonNullable<import('../src/chrome-devtools-relay.js').ChromeDevtoolsRelayProbeOptions['connect']>
    >(async (baseUrl, credential, timeoutMs, protocol) =>
      connectChromeDevtoolsRelay({ baseUrl, credential, timeoutMs, protocol })
    );
    await expect(
      rewriteChromeDevtoolsArgsForRelay(
        'npx',
        args,
        { ...env, MCPORTER_CHROME_DEVTOOLS_RELAY_URL: older.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_URL! },
        {
          discovery: { platform: 'linux' },
          discover: async ({ args: command }) =>
            command.includes('--auth-version')
              ? { kind: 'unsupported-auth-version' }
              : {
                  kind: 'success',
                  stdout: Buffer.from(older.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR!),
                },
          connect,
        }
      )
    ).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await proxy?.close();
    await Promise.all([modern.close(), older.close()]);
    await Promise.all([
      removePrivateFixtureDirectory(modern.directory),
      removePrivateFixtureDirectory(older.directory),
      removePrivateFixtureDirectory(state),
    ]);
  }
});

it('does not reuse a rollback approval for a changed tunnel transport or a later v3 observation', async () => {
  const state = await privateFixtureDirectory('relay-review-consent-');
  vi.stubEnv('MCPORTER_DAEMON_DIR', state);
  const aliases = [
    browserProtocolAlias(['owner', 'review-owner', 'relay:18797']),
    browserProtocolAlias(['key', 'review-key', 'relay:18797']),
  ];
  const context = {
    transportUrl: 'http://127.0.0.1:29001/',
    owner: 'review-owner',
    profile: 'chrome',
    keyId: 'review-key',
    listener: 'relay:18797',
    olderHost: true,
  };
  const retain = retainBrowserProtocolMinimum;
  try {
    await retain(aliases, 3, context);
    await expect(retain(aliases, 2, context)).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
    const rejected = await retainBrowserProtocolMinimum(aliases, 2, context).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(BrowserProtocolMinimumError);
    const confirmation = (rejected as BrowserProtocolMinimumError).rollback!.confirmation;
    await allowBrowserProtocolRollback(confirmation, (pending) =>
      matchesBrowserProtocolRollback(pending, aliases, context)
    );
    await expect(retain(aliases, 2, { ...context, transportUrl: 'http://127.0.0.1:29002/' })).rejects.toMatchObject({
      code: 'browser_protocol_minimum',
    });
    await retain(aliases, 3, context);
    await expect(
      allowBrowserProtocolRollback(confirmation, (pending) => matchesBrowserProtocolRollback(pending, aliases, context))
    ).rejects.toThrow();
  } finally {
    await removePrivateFixtureDirectory(state);
  }
});
