import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { deriveBrowserRelayKeyId } from '../src/browser-relay-auth-v2.js';
import { connectChromeDevtoolsRelay } from '../src/chrome-devtools-relay-client.js';
import {
  rewriteChromeDevtoolsArgsForRelay,
  type ChromeDevtoolsRelayProbeOptions,
} from '../src/chrome-devtools-relay.js';
import { browserProtocolAlias } from '../src/daemon/browser-protocol-minimum.js';
import { createRelayFixture } from './helpers/chrome-relay.js';
import { ensureDistBuilt } from './helpers/dist.js';
import { privateFixtureDirectory, removePrivateFixtureDirectory } from './helpers/private-directory.js';

async function exactSchema1Writer() {
  const paths = new URL('../dist/daemon/paths.js', import.meta.url);
  await ensureDistBuilt(fileURLToPath(paths));
  const source = await fs.readFile(new URL('./fixtures/browser-protocol-minimum-schema1.txt', import.meta.url), 'utf8');
  expect(createHash('sha256').update(source).digest('hex')).toBe(
    '09a1a5d5974ff9d3a20eff6e8c744dded3fbd6127887a50807a9892acc86b588'
  );
  const executable = stripTypeScriptTypes(source, { mode: 'strip' }).replace(
    "from './paths.js'",
    `from '${paths.href}'`
  );
  return (await import(`data:text/javascript;base64,${Buffer.from(executable).toString('base64')}`)) as Pick<
    typeof import('../src/daemon/browser-protocol-minimum.js'),
    'retainBrowserProtocolMinimum'
  >;
}

function olderDiscovery(encoded: string): NonNullable<ChromeDevtoolsRelayProbeOptions['discover']> {
  return async ({ args }) =>
    args.includes('--auth-version')
      ? { kind: 'unsupported-auth-version' }
      : { kind: 'success', stdout: Buffer.from(encoded) };
}

it('admits unrelated old host B after the exact schema1 writer pinned A, without losing A history', async () => {
  const directory = await privateFixtureDirectory('relay-schema1-upgrade-');
  vi.stubEnv('MCPORTER_DAEMON_DIR', directory);
  const a = await createRelayFixture(2, 'a'.repeat(64));
  const b = await createRelayFixture(2, 'b'.repeat(64));
  let proxy: Awaited<ReturnType<typeof rewriteChromeDevtoolsArgsForRelay>>['proxy'];
  try {
    const previous = await exactSchema1Writer();
    const oldA = JSON.parse(a.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR!);
    const historicalListener = new URL(oldA.browserUrl).port === '18797' ? 'relay:18798' : 'relay:18797';
    const oldAliases = [
      browserProtocolAlias(['owner', 'schema1-host-a', historicalListener]),
      browserProtocolAlias(['key', oldA.auth.keyId, historicalListener]),
      browserProtocolAlias(['host', '4'.repeat(64), 'chrome', historicalListener]),
    ];
    await previous.retainBrowserProtocolMinimum(oldAliases, 3);
    const filename = path.join(directory, 'daemon', 'browser-protocol.sqlite');
    const oldDb = new DatabaseSync(filename);
    try {
      expect(oldDb.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
      expect(oldDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([{ name: 'minimum' }]);
    } finally {
      oldDb.close();
    }
    let data: unknown;
    const connected = await rewriteChromeDevtoolsArgsForRelay(
      'npx',
      ['chrome-devtools-mcp', '--autoConnect'],
      {
        OPENCLAW_OAUTH_DIR: b.directory,
        MCPORTER_CHROME_DEVTOOLS_RELAY_OWNER: 'schema1-host-b',
        MCPORTER_CHROME_DEVTOOLS_RELAY_URL: b.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_URL!,
      },
      {
        discover: async () => ({ kind: 'unavailable' }),
        connect: async (baseUrl, credential, timeoutMs, protocol) => {
          const list = await connectChromeDevtoolsRelay({
            baseUrl,
            credential,
            timeoutMs,
            protocol,
            flow: 'json-list',
          });
          expect(list.reason).toBe('success');
          data = list.json;
          return connectChromeDevtoolsRelay({ baseUrl, credential, timeoutMs, protocol });
        },
      }
    );
    proxy = connected.proxy;
    expect(connected.applied).toBe(true);
    expect(data).toEqual([{ id: 'target-1', url: 'about:blank' }]);
    await proxy?.close();
    proxy = undefined;
    const associated = new DatabaseSync(filename);
    try {
      associated.exec(
        'CREATE TABLE IF NOT EXISTS minimum_binding (alias TEXT PRIMARY KEY, key_id TEXT NOT NULL) STRICT'
      );
      const bind = associated.prepare('INSERT OR REPLACE INTO minimum_binding(alias, key_id) VALUES (?, ?)');
      for (const alias of oldAliases) bind.run(alias, 'previously-associated-key');
    } finally {
      associated.close();
    }
    const connect = vi.fn<NonNullable<ChromeDevtoolsRelayProbeOptions['connect']>>(
      async (baseUrl, credential, timeoutMs, protocol) =>
        connectChromeDevtoolsRelay({ baseUrl, credential, timeoutMs, protocol })
    );
    const envA = {
      OPENCLAW_OAUTH_DIR: a.directory,
      MCPORTER_CHROME_DEVTOOLS_RELAY_OWNER: 'schema1-host-a',
      MCPORTER_CHROME_DEVTOOLS_RELAY_URL: oldA.browserUrl as string,
    };
    await expect(
      rewriteChromeDevtoolsArgsForRelay('npx', ['chrome-devtools-mcp', '--autoConnect'], envA, {
        discover: olderDiscovery(JSON.stringify(oldA)),
        connect,
      })
    ).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
    const rotatedKey = 'c'.repeat(64);
    const rotated = { ...oldA, auth: { ...oldA.auth, keyId: deriveBrowserRelayKeyId(Buffer.from(rotatedKey, 'hex')) } };
    const options = { discover: olderDiscovery(JSON.stringify(rotated)), readToken: () => rotatedKey, connect };
    await expect(
      rewriteChromeDevtoolsArgsForRelay('npx', ['chrome-devtools-mcp', '--autoConnect'], envA, options)
    ).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
    await expect(
      rewriteChromeDevtoolsArgsForRelay(
        'npx',
        ['chrome-devtools-mcp', '--autoConnect'],
        {
          ...envA,
          MCPORTER_CHROME_DEVTOOLS_RELAY_OWNER: 'relabeled-a',
          MCPORTER_CHROME_DEVTOOLS_RELAY_URL: 'http://127.0.0.1:29999',
        },
        options
      )
    ).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
    expect(connect).not.toHaveBeenCalled();
    const oldB = JSON.parse(b.definition.env!.MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR!);
    await previous.retainBrowserProtocolMinimum(
      [
        browserProtocolAlias(['owner', 'schema1-host-b', 'relay:12345']),
        browserProtocolAlias(['key', oldB.auth.keyId, 'relay:12345']),
      ],
      3
    );
    await expect(
      rewriteChromeDevtoolsArgsForRelay(
        'npx',
        ['chrome-devtools-mcp', '--autoConnect'],
        {
          OPENCLAW_OAUTH_DIR: b.directory,
          MCPORTER_CHROME_DEVTOOLS_RELAY_OWNER: 'schema1-host-b',
          MCPORTER_CHROME_DEVTOOLS_RELAY_URL: oldB.browserUrl as string,
        },
        { discover: async () => ({ kind: 'unavailable' }), connect }
      )
    ).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
    expect(connect).not.toHaveBeenCalled();
    const finalDb = new DatabaseSync(filename);
    try {
      expect(finalDb.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
      for (const alias of oldAliases)
        expect(finalDb.prepare('SELECT version FROM minimum WHERE alias = ?').get(alias)?.version).toBe(3);
    } finally {
      finalDb.close();
    }
  } finally {
    await proxy?.close();
    await Promise.all([a.close(), b.close()]);
    await Promise.all([
      removePrivateFixtureDirectory(a.directory),
      removePrivateFixtureDirectory(b.directory),
      removePrivateFixtureDirectory(directory),
    ]);
    vi.unstubAllEnvs();
  }
});
