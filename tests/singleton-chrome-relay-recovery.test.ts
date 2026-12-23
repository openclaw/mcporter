import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { ServerDefinition } from '../src/config.js';
import { DaemonClient, resolveDaemonPaths } from '../src/daemon/client.js';
import { runDaemonHost, type DaemonHostHandle } from '../src/daemon/host.js';
import { isProcessRunning } from '../src/process-utils.js';
import * as relayDiscovery from '../src/chrome-devtools-relay-discovery.js';
import { createRelayFixture } from './helpers/chrome-relay.js';
import { privateFixtureDirectory } from './helpers/private-directory.js';
import { fixtureResult } from './helpers/singleton.js';
import { budget } from './helpers/timing.js';

// Keep relay recovery independent of Windows process-inventory timing. Real
// ownership and retirement checks have dedicated process-retirement integration coverage.
vi.mock('../src/daemon/process-retirement.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/daemon/process-retirement.js')>();
  return process.platform === 'win32'
    ? {
        ...actual,
        ownedProcessTree: vi.fn().mockResolvedValue([]),
        awaitRetirement: vi.fn().mockResolvedValue(undefined),
      }
    : actual;
});

vi.setConfig({ testTimeout: budget(15_000) });

it.each([false, true])(
  'does not treat a slow first caller as a new request after another first call loses its response (recovered=%s)',
  async (recovered) => {
    const f = await chromeRecoveryFixture({ hostUpgrade: true, holdSecondDiscovery: true });
    try {
      const slow = outcome(f.call('one', 'identity'));
      await f.discoveryHeld;
      const interrupted = outcome(f.call('two', 'held_write'));
      await f.waitForFile('held');
      await f.relay.disconnectCdp();
      expectFailure(await interrupted);
      if (recovered) await f.call('three', 'identity');
      f.releaseDiscovery();
      const result = await slow;
      expectFailure(result);
      if (!result.ok) expect(result.error).toMatchObject({ code: 'browser_owner_conflict' });
      expect(await f.lines('requests')).toEqual(recovered ? ['identity'] : []);
      expect(await f.lines('effects')).toEqual(['write']);
      expect(await f.launches()).toHaveLength(recovered ? 2 : 1);
      await f.call('one', 'identity');
      expect(await f.lines('requests')).toEqual(recovered ? ['identity', 'identity'] : ['identity']);
    } finally {
      f.releaseDiscovery();
      await f.close();
    }
  }
);

it('gives retry guidance when the same listener upgrades during initial MCP setup', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true, holdSetup: true });
  try {
    await f.generic('create_entities', { entities: ['retained-session'] });
    const pending = outcome(f.call('one', 'identity'));
    await f.waitForFile('setup');
    f.relay.upgradeToV3();
    await f.releaseSetup();
    const result = await pending;
    expectFailure(result);
    if (!result.ok) {
      expect(String(result.error)).toContain('new explicit request');
      expect(String(result.error)).not.toContain('drain and stop');
      expect(String(result.error)).not.toContain('Restore the intended listener');
    }
    expect(await f.lines('requests')).toEqual([]);
    await f.call('two', 'identity');
    expect(await f.lines('requests')).toEqual(['identity']);
    expect(await f.generic('list_entities', {})).toMatchObject({
      structuredContent: { entities: ['retained-session'] },
    });
  } finally {
    await f.close();
  }
});

it('authenticates a reserved owner upgrade when initial discovery created no Chrome transport', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true, failSecondDiscovery: true });
  try {
    await f.generic('create_entities', { entities: ['retained-session'] });
    await expect(f.call('one', 'identity')).rejects.toMatchObject({
      code: 'relay_discovery_failed',
      message: expect.stringContaining('discovery-timeout'),
    });
    expect(await f.launches()).toEqual([]);
    f.relay.upgradeToV3({ failAuthentication: true });
    const failedProbe = await outcome(f.call('two', 'identity'));
    expectFailure(failedProbe);
    if (!failedProbe.ok) {
      expect(String(failedProbe.error)).toContain('Restore the intended listener');
      expect(String(failedProbe.error)).not.toContain('transport was retained');
    }
    f.relay.upgradeToV3();
    await f.call('two', 'identity');
    expect(await f.launches()).toHaveLength(1);
    expect(await f.lines('requests')).toEqual(['identity']);
    expect(await f.generic('list_entities', {})).toMatchObject({
      structuredContent: { entities: ['retained-session'] },
    });
  } finally {
    await f.close();
  }
});

it.each([false, true])(
  'drains a known Chrome call and upgrades the same listener without replay (explicit URL %s)',
  async (explicitUrl) => {
    const f = await chromeRecoveryFixture({ hostUpgrade: true, explicitUrl });
    try {
      const first = fixtureResult(await f.call('one', 'identity'));
      await f.generic('create_entities', { entities: ['retained-session'] });
      const held = outcome(f.call('one', 'held_known_write'));
      await f.waitForFile('known-held');
      f.relay.upgradeToV3();
      const queued = outcome(f.call('two', 'identity'));
      await vi.waitFor(() => {
        const status = f.host.status();
        expect(
          status.servers.find((server) => server.connectionId === status.browserOwner?.connectionId)?.activeCalls
        ).toBe(2);
      });
      await f.releaseKnownCall();
      expect((await held).ok).toBe(true);
      const result = await queued;
      if (!result.ok) throw result.error;
      const replacement = fixtureResult(result.result);
      expect(replacement.id).not.toBe(first.id);
      expect(fixtureResult(await f.call('one', 'identity')).id).toBe(replacement.id);
      expect(await f.lines('effects')).toEqual(['known-write']);
      expect(await f.lines('requests')).toEqual(['identity', 'identity', 'identity']);
      expect(await f.launches()).toHaveLength(2);
      expect(f.host.status().servers[0]?.connectionGeneration).toBe(2);
      expect(await f.generic('list_entities', {})).toMatchObject({
        structuredContent: { entities: ['retained-session'] },
      });
    } finally {
      await f.close();
    }
  }
);

it('keeps a warm prefer-policy replacement on authenticated v3 when CDP setup fails', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true, relayPolicy: 'prefer' });
  try {
    await f.call('one', 'identity');
    f.relay.upgradeToV3({ failCdp: true });
    await expect(f.call('two', 'identity')).rejects.toBeInstanceOf(Error);
    expect(await f.lines('requests')).toEqual(['identity']);
    expect(await f.launches()).toHaveLength(1);
    expect(f.host.status().servers[0]?.chromeDevtoolsRelay).toMatchObject({
      route: 'unavailable',
      policy: 'require',
    });
  } finally {
    await f.close();
  }
});

it('upgrades an authenticated warm listener independently of its tab-list size', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true });
  try {
    const first = fixtureResult(await f.call('one', 'identity'));
    f.relay.upgradeToV3({ jsonList: [{ id: 'tab-1', type: 'page', title: 'x'.repeat(70_000) }] });
    const replacement = fixtureResult(await f.call('two', 'identity'));
    expect(replacement.id).not.toBe(first.id);
    expect(await f.launches()).toHaveLength(2);
    expect(await f.lines('requests')).toEqual(['identity', 'identity']);
  } finally {
    await f.close();
  }
});

it.each(['failAuthentication', 'wrongListener'] as const)(
  'refuses a warm host upgrade with %s without dispatching or replacing Chrome',
  async (control) => {
    const f = await chromeRecoveryFixture({ hostUpgrade: true });
    try {
      await f.call('one', 'identity');
      f.relay.upgradeToV3({ [control]: true });
      await expect(f.call('two', 'identity')).rejects.toMatchObject({ code: 'browser_owner_conflict' });
      expect(await f.lines('requests')).toEqual(['identity']);
      expect(await f.launches()).toHaveLength(1);
      expect(f.host.status().servers[0]?.connectionGeneration).toBe(1);
    } finally {
      await f.close();
    }
  }
);

it('retains the warm owner after transient authentication failure and gives safe retry guidance', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true });
  try {
    await f.call('one', 'identity');
    await f.generic('create_entities', { entities: ['retained-session'] });
    f.relay.upgradeToV3({ failAuthentication: true });
    const failed = await outcome(f.call('two', 'identity'));
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error).toMatchObject({ code: 'browser_owner_conflict' });
      expect(String(failed.error)).toContain('new explicit request');
      expect(String(failed.error)).not.toMatch(/retirement is required|drain and stop/);
    }
    expect(await f.launches()).toHaveLength(1);
    f.relay.upgradeToV3();
    await f.call('two', 'identity');
    expect(await f.launches()).toHaveLength(2);
    expect(await f.generic('list_entities', {})).toMatchObject({
      structuredContent: { entities: ['retained-session'] },
    });
  } finally {
    await f.close();
  }
});

it('does not retire or replay an uncertain Chrome call during a host upgrade', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true });
  try {
    await f.call('one', 'identity');
    const held = outcome(f.call('one', 'held_known_write', budget(100)));
    await f.waitForFile('known-held');
    const result = await held;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ code: 'operation_timeout' });
    f.relay.upgradeToV3();
    await expect(f.call('two', 'identity')).rejects.toMatchObject({ code: 'browser_owner_conflict' });
    expect(await f.lines('effects')).toEqual(['known-write']);
    expect(await f.lines('requests')).toEqual(['identity']);
    expect(await f.launches()).toHaveLength(1);
  } finally {
    await f.releaseKnownCall();
    await f.close();
  }
});

it('refuses a warm replacement after a dispatched Chrome write loses its response', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true });
  try {
    await f.call('one', 'identity');
    const held = outcome(f.call('one', 'held_known_write'));
    await f.waitForFile('known-held');
    f.relay.upgradeToV3({ failAuthentication: true });
    await f.relay.disconnectCdp();
    const interrupted = await held;
    expectFailure(interrupted);
    if (!interrupted.ok) {
      expect(interrupted.error).toMatchObject({ code: 'operation_outcome_unknown' });
      expect(String(interrupted.error)).toMatch(/check the page/i);
    }
    const failedProbe = await outcome(f.call('two', 'identity'));
    expect(failedProbe.ok).toBe(false);
    if (!failedProbe.ok) {
      expect(failedProbe.error).toMatchObject({ code: 'browser_owner_conflict' });
      expect(String(failedProbe.error)).toContain('drain and stop');
      expect(String(failedProbe.error)).not.toContain('new explicit request');
    }
    f.relay.upgradeToV3();
    await expect(f.call('two', 'identity')).rejects.toMatchObject({ code: 'browser_owner_conflict' });
    expect(await f.lines('effects')).toEqual(['known-write']);
    expect(await f.lines('requests')).toEqual(['identity']);
    expect(await f.launches()).toHaveLength(1);
  } finally {
    await f.releaseKnownCall();
    await f.close();
  }
});

it('keeps the replacement on the listener authenticated for cutover despite later discovery changes', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true });
  const other = await createRelayFixture();
  other.upgradeToV3();
  try {
    await f.call('one', 'identity');
    f.relay.upgradeToV3({ afterJsonListAuthentication: () => f.discoverFrom(other) });
    await expect(f.call('two', 'identity')).rejects.toMatchObject({ code: 'browser_owner_conflict' });
    expect(other.activeCdpConnections).toBe(0);
    f.discoverFrom(f.relay);
    await f.call('two', 'identity');
    expect(other.activeCdpConnections).toBe(0);
    expect(f.relay.activeCdpConnections).toBe(1);
    expect(await f.lines('requests')).toEqual(['identity', 'identity']);
  } finally {
    await f.close();
    await other.close();
    await fs.rm(other.directory, { recursive: true, force: true });
  }
});

it('replaces an idle Chrome child once after its relay disappears while stdio stays alive', async () => {
  const f = await chromeRecoveryFixture();
  try {
    const first = fixtureResult(await f.call('one', 'identity'));
    const [firstProcess] = await f.launches();
    const generation = f.host.status().generation;
    await f.relay.disconnectCdp();
    await vi.waitFor(() => expect(f.host.status().servers[0]?.connected).toBe(false), { timeout: budget(5_000) });
    expect(await f.launches()).toHaveLength(1);

    const [a, b] = await Promise.all([f.call('one', 'identity'), f.call('two', 'identity')]);
    const replacement = fixtureResult(a);
    expect(replacement.id).not.toBe(first.id);
    expect(fixtureResult(b).id).toBe(replacement.id);
    expect(f.host.status().generation).toBe(generation);
    expect(f.host.status().servers[0]?.connectionGeneration).toBe(2);
    expect(await f.launches()).toHaveLength(2);
    expect(f.relay.activeConnections).toBe(1);
    await vi.waitFor(() => expect(isProcessRunning(firstProcess!.pid)).toBe(false), { timeout: budget(5_000) });
  } finally {
    await f.close();
  }
});

it('rejects calls queued before an interrupted write and recovers only on a later explicit call', async () => {
  const f = await chromeRecoveryFixture();
  try {
    const first = fixtureResult(await f.call('one', 'identity'));
    const interrupted = outcome(f.call('one', 'held_write'));
    await f.waitForFile('held');
    const queued = outcome(f.call('two', 'identity'));
    await vi.waitFor(() => expect(f.host.status().servers[0]?.activeCalls).toBe(2));
    await f.relay.disconnectCdp();
    expectFailure(await interrupted);
    expect(await f.lines('effects')).toEqual(['write']);
    const queuedResult = await queued;
    expect(queuedResult.ok).toBe(false);
    if (!queuedResult.ok) expect(queuedResult.error).toMatchObject({ code: 'browser_owner_conflict' });
    expect(await f.lines('requests')).toEqual(['identity']);
    expect(await f.launches()).toHaveLength(1);
    expect(f.host.status().servers[0]?.connectionGeneration).toBe(1);
    const replacement = fixtureResult(await f.call('two', 'identity'));
    expect(replacement.id).not.toBe(first.id);
    expect(fixtureResult(await f.call('one', 'identity')).id).toBe(replacement.id);
    expect(f.host.status().servers[0]?.connectionGeneration).toBe(2);
    expect(await f.launches()).toHaveLength(2);
    expect(await f.lines('effects')).toEqual(['write']);
  } finally {
    await f.close();
  }
});

it('rejects a queued call after a second unknown outcome on the same connection generation', async () => {
  const f = await chromeRecoveryFixture({ hostUpgrade: true });
  try {
    await f.call('one', 'identity');
    const first = await outcome(f.call('one', 'held_known_write', budget(100)));
    expectFailure(first);
    if (!first.ok) expect(first.error).toMatchObject({ code: 'operation_timeout' });
    const second = outcome(f.call('one', 'held_known_write', budget(500)));
    await vi.waitFor(async () => expect(await f.lines('effects')).toEqual(['known-write', 'known-write']));
    const queued = outcome(f.call('two', 'identity'));
    await vi.waitFor(() => expect(f.host.status().servers[0]?.activeCalls).toBe(2));
    const secondResult = await second;
    expectFailure(secondResult);
    if (!secondResult.ok) expect(secondResult.error).toMatchObject({ code: 'operation_timeout' });
    const queuedResult = await queued;
    expect(queuedResult.ok).toBe(false);
    if (!queuedResult.ok) expect(queuedResult.error).toMatchObject({ code: 'browser_owner_conflict' });
    expect(await f.lines('requests')).toEqual(['identity']);
    expect(await f.launches()).toHaveLength(1);
    expect(f.host.status().servers[0]?.connectionGeneration).toBe(1);
  } finally {
    await f.releaseKnownCall();
    await f.close();
  }
});

it.each(['legacy', 'auto'] as const)(
  'fails %s setup without a tool effect when the relay is lost before MCP initialization',
  async (protocolVersion) => {
    const f = await chromeRecoveryFixture({ holdSetup: true, protocolVersion });
    try {
      const interrupted = outcome(f.call('one', 'identity'));
      await f.waitForFile('setup');
      const [firstProcess] = await f.launches();
      await f.relay.disconnectCdp();
      expectFailure(await interrupted);
      expect(await f.lines('requests')).toEqual([]);
      expect(await f.launches()).toHaveLength(1);
      await f.releaseSetup();

      const replacement = fixtureResult(await f.call('one', 'identity'));
      expect(replacement.id).not.toBe(firstProcess!.id);
      expect(await f.lines('requests')).toEqual(['identity']);
      expect(await f.launches()).toHaveLength(2);
      expect(f.relay.activeConnections).toBe(1);
    } finally {
      await f.close();
    }
  }
);

it('releases the Chrome child and proxy during intentional host cleanup without resurrecting them', async () => {
  const f = await chromeRecoveryFixture();
  try {
    await f.call('one', 'identity');
    const launched = await f.launches();
    await f.host.close();
    await vi.waitFor(
      () => {
        expect(f.relay.activeConnections).toBe(0);
        expect(launched.every(({ pid }) => !isProcessRunning(pid))).toBe(true);
      },
      { timeout: budget(5_000) }
    );
    await f.host.close();
    expect(f.host.status().servers).toEqual([]);
    expect(await f.launches()).toEqual(launched);
  } finally {
    await f.close();
  }
});

type Launch = { id: string; pid: number };
type Outcome = { ok: true; result: unknown } | { ok: false; error: unknown };

function outcome(operation: Promise<unknown>): Promise<Outcome> {
  return operation.then(
    (result) => ({ ok: true, result }),
    (error: unknown) => ({ ok: false, error })
  );
}

function expectFailure(result: Outcome): void {
  if (result.ok) expect(result.result).toMatchObject({ isError: true });
  else expect(result.error).toBeInstanceOf(Error);
}

async function chromeRecoveryFixture(
  options: {
    holdSetup?: boolean;
    protocolVersion?: 'legacy' | 'auto';
    hostUpgrade?: boolean;
    explicitUrl?: boolean;
    failSecondDiscovery?: boolean;
    holdSecondDiscovery?: boolean;
    relayPolicy?: 'prefer' | 'require';
  } = {}
) {
  const root = await privateFixtureDirectory('mcp-relay-recovery-');
  const relay = await createRelayFixture();
  let discoveredRelay = relay;
  let discoveries = 0;
  let releaseDiscovery!: () => void;
  let markDiscoveryHeld!: () => void;
  const discoveryRelease = new Promise<void>((resolve) => {
    releaseDiscovery = resolve;
  });
  const discoveryHeld = new Promise<void>((resolve) => {
    markDiscoveryHeld = resolve;
  });
  const discovery = options.hostUpgrade
    ? vi.spyOn(relayDiscovery, 'discoverOpenClawRelayUrl').mockImplementation(async () => {
        discoveries++;
        if (options.failSecondDiscovery && discoveries === 2) return { reason: 'timeout' };
        if (options.holdSecondDiscovery && discoveries === 2) {
          markDiscoveryHeld();
          await discoveryRelease;
        }
        const metadata = discoveredRelay.metadata();
        return relayDiscovery.validateDiscoveryCommandResult(
          { kind: 'success', stdout: Buffer.from(JSON.stringify(metadata)) },
          (metadata.auth as { keyId: string }).keyId
        );
      })
    : undefined;
  const previous = process.env.MCPORTER_DAEMON_DIR;
  process.env.MCPORTER_DAEMON_DIR = path.join(root, '.mcporter');
  const info = os.userInfo();
  const identity = vi.spyOn(os, 'userInfo').mockReturnValue({ ...info, homedir: root });
  const clients = new Map<string, DaemonClient>();
  const inFlight = new Set<Promise<unknown>>();
  let host: DaemonHostHandle | undefined;
  let relayClosed = false;
  const lines = async (name: string): Promise<string[]> => {
    try {
      return (await fs.readFile(path.join(root, name), 'utf8')).trim().split('\n').filter(Boolean);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };
  const launches = async (): Promise<Launch[]> => (await lines('launches')).map((line) => JSON.parse(line) as Launch);
  const releaseSetup = () => fs.rm(path.join(root, 'hold-setup'), { force: true });
  const releaseKnownCall = () => fs.rm(path.join(root, 'hold-known'), { force: true });
  const close = async () => {
    releaseDiscovery();
    try {
      await releaseSetup();
      await releaseKnownCall();
      if (!relayClosed) {
        relayClosed = true;
        await relay.close();
      }
      await Promise.allSettled(inFlight);
      await Promise.allSettled([...clients.values()].map((client) => client.release()));
      await host?.close();
      const launched = await launches();
      await vi.waitFor(() => expect(launched.every(({ pid }) => !isProcessRunning(pid))).toBe(true), {
        timeout: budget(5_000),
      });
    } finally {
      identity.mockRestore();
      discovery?.mockRestore();
      if (previous === undefined) delete process.env.MCPORTER_DAEMON_DIR;
      else process.env.MCPORTER_DAEMON_DIR = previous;
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(relay.directory, { recursive: true, force: true });
    }
  };
  try {
    if (options.holdSetup) await fs.writeFile(path.join(root, 'hold-setup'), 'hold');
    if (options.hostUpgrade) await fs.writeFile(path.join(root, 'hold-known'), 'hold');
    const command = path.join(root, 'chrome-devtools-mcp');
    await fs.writeFile(command, chromeChild(root), { mode: 0o700 });
    const env: Record<string, string> = { ...relay.definition.env, HOME: root, USERPROFILE: root };
    if (options.hostUpgrade) {
      delete env.MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR;
      if (!options.explicitUrl) delete env.MCPORTER_CHROME_DEVTOOLS_RELAY_URL;
    }
    const definition: ServerDefinition = {
      name: 'chrome-devtools',
      command: { kind: 'stdio', command, args: ['--autoConnect'], cwd: root },
      env,
      protocolVersion: options.protocolVersion ?? 'legacy',
      lifecycle: { mode: 'keep-alive' },
      chromeDevtoolsRelay: options.relayPolicy ?? 'require',
    };
    await fs.mkdir(path.join(root, '.mcporter'), { recursive: true });
    await fs.writeFile(
      path.join(root, '.mcporter', 'mcporter.json'),
      JSON.stringify({
        imports: [],
        mcpServers: {
          'chrome-devtools': {
            command,
            args: ['--autoConnect'],
            cwd: root,
            env,
            protocolVersion: options.protocolVersion ?? 'legacy',
            lifecycle: 'keep-alive',
            chromeDevtoolsRelay: options.relayPolicy ?? 'require',
          },
        },
      })
    );
    host = await runDaemonHost({ ...resolveDaemonPaths(''), configPath: '' });
    return {
      host,
      relay,
      discoveryHeld,
      releaseDiscovery,
      discoverFrom(next: typeof relay) {
        discoveredRelay = next;
      },
      lines,
      launches,
      releaseSetup,
      releaseKnownCall,
      close,
      async generic(tool: string, args: Record<string, unknown>) {
        let client = clients.get('generic-memory');
        if (!client) {
          client = new DaemonClient({ configPath: '' });
          client.setDefinitions([
            {
              name: 'generic-memory',
              command: {
                kind: 'stdio',
                command: process.execPath,
                args: [fileURLToPath(new URL('./fixtures/stdio-memory-server.mjs', import.meta.url))],
                cwd: root,
              },
              protocolVersion: 'legacy',
              lifecycle: { mode: 'keep-alive' },
            },
          ]);
          clients.set('generic-memory', client);
        }
        const operation = client.callTool({ server: 'generic-memory', tool, args });
        inFlight.add(operation);
        try {
          return await operation;
        } finally {
          inFlight.delete(operation);
        }
      },
      async waitForFile(name: string) {
        await vi.waitFor(async () => expect(await lines(name)).not.toEqual([]), { timeout: budget(5_000) });
      },
      async call(alias: string, tool: string, timeoutMs?: number) {
        let client = clients.get(alias);
        if (!client) {
          client = new DaemonClient({ configPath: '' });
          client.setDefinitions([{ ...definition, name: alias }]);
          clients.set(alias, client);
        }
        const operation = client.callTool({ server: alias, tool, timeoutMs });
        inFlight.add(operation);
        try {
          return await operation;
        } finally {
          inFlight.delete(operation);
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function chromeChild(root: string): string {
  const require = createRequire(import.meta.url);
  return `#!${process.execPath}
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {McpServer} from '${pathToFileURL(require.resolve('@modelcontextprotocol/sdk/server/mcp.js')).href}';
import {StdioServerTransport} from '${pathToFileURL(require.resolve('@modelcontextprotocol/sdk/server/stdio.js')).href}';
const root=${JSON.stringify(root)};
const id=randomUUID();
fs.appendFileSync(path.join(root,'launches'),JSON.stringify({id,pid:process.pid})+'\\n');
const url=new URL(process.argv[process.argv.indexOf('--wsEndpoint')+1]);
const headers=JSON.parse(process.argv[process.argv.indexOf('--wsHeaders')+1]);
const ws=net.createConnection(Number(url.port),url.hostname);
let relayClosed=false;
const closed=new Promise(resolve=>ws.once('close',()=>{relayClosed=true;resolve();}));
ws.on('error',()=>{});
process.stdin.once('end',()=>process.exit(0));
await new Promise((resolve,reject)=>{
  let response='';
  ws.once('connect',()=>ws.write('GET '+url.pathname+' HTTP/1.1\\r\\nHost: '+url.host+'\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\nSec-WebSocket-Version: 13\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nAuthorization: '+headers.Authorization+'\\r\\n\\r\\n'));
  ws.on('data',chunk=>{response+=chunk.toString();if(response.includes('\\r\\n\\r\\n'))response.startsWith('HTTP/1.1 101 ')?resolve():reject(new Error('Fixture relay handshake failed'));});
  ws.once('error',reject);
  void closed.then(()=>reject(new Error('Fixture relay closed during handshake')));
});
fs.writeFileSync(path.join(root,'setup'),id);
while(fs.existsSync(path.join(root,'hold-setup'))&&!relayClosed)await new Promise(resolve=>setTimeout(resolve,5));
const failed=()=>({isError:true,content:[{type:'text',text:'Fixture browser connection is unavailable'}]});
const server=new McpServer({name:'synthetic-chrome',version:'1'});
server.registerTool('identity',{inputSchema:{}},async()=>{
  if(relayClosed)return failed();
  fs.appendFileSync(path.join(root,'requests'),'identity\\n');
  return {content:[{type:'text',text:JSON.stringify({id,relay:true})}]};
});
server.registerTool('held_write',{inputSchema:{}},async()=>{
  if(relayClosed)return failed();
  fs.appendFileSync(path.join(root,'effects'),'write\\n');
  fs.writeFileSync(path.join(root,'held'),'entered');
  await closed;
  return failed();
});
server.registerTool('held_known_write',{inputSchema:{}},async()=>{
  if(relayClosed)return failed();
  fs.appendFileSync(path.join(root,'effects'),'known-write\\n');
  fs.writeFileSync(path.join(root,'known-held'),'entered');
  while(fs.existsSync(path.join(root,'hold-known')))await new Promise(resolve=>setTimeout(resolve,5));
  return {content:[{type:'text',text:JSON.stringify({id,relay:true})}]};
});
await server.connect(new StdioServerTransport());
`;
}
