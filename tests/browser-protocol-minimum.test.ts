import { privateFixtureDirectory, removePrivateFixtureDirectory } from './helpers/private-directory.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  allowBrowserProtocolRollback as allowRollback,
  browserProtocolAlias as alias,
  BrowserProtocolMinimumError,
  completeBrowserProtocolV3 as completeV3,
  matchesBrowserProtocolRollback,
  readBrowserProtocolRollback,
  retainBrowserProtocolMinimum as retain,
  revokeBrowserProtocolRollback,
  type BrowserProtocolRelationship,
  type BrowserProtocolRollback,
} from '../src/daemon/browser-protocol-minimum.js';
import { handleDaemonCli } from '../src/cli/daemon-command.js';
import { secureDaemonDirectory } from '../src/daemon/paths.js';

let directory: string;
beforeEach(async () => {
  directory = await privateFixtureDirectory('relay-minimum-');
  vi.stubEnv('MCPORTER_DAEMON_DIR', directory);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await removePrivateFixtureDirectory(directory);
});

const state: BrowserProtocolRelationship = {
  transportUrl: 'http://127.0.0.1:29001/',
  owner: 'host-a',
  profile: 'default',
  keyId: 'old',
  listener: 'relay:18797',
  olderHost: true,
};
async function refused(aliases: readonly string[], relationship = state): Promise<BrowserProtocolRollback> {
  try {
    await retain(aliases, 2, relationship);
  } catch (error) {
    if (error instanceof BrowserProtocolMinimumError && error.rollback) return error.rollback;
    throw error;
  }
  throw new Error('Expected a protocol-minimum refusal.');
}
const verify =
  (aliases: readonly string[], relationship = state) =>
  (pending: BrowserProtocolRollback) =>
    matchesBrowserProtocolRollback(pending, aliases, relationship);

it('retains a relationship through closed handles, key rotation and separate old targets', async () => {
  const owner = alias(['owner', 'host-a', 'relay:18797']);
  const oldKey = alias(['key', 'old', 'relay:18797']);
  const newKey = alias(['key', 'new', 'relay:18797']);
  await retain([owner, oldKey], 2);
  await retain([owner, oldKey], 3);
  await retain([owner, newKey], 3);
  await expect(retain([owner, newKey], 2)).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
  await expect(retain([oldKey], 2)).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
  await retain([alias(['owner', 'host-b', 'relay:18797'])], 2);
  await retain([alias(['owner', 'host-a', 'relay:19000'])], 2);
});

it('does not recreate a corrupt, future, or unsafe database as empty history', async () => {
  await retain([alias(['owner', 'host-a'])], 3);
  const file = path.join(directory, 'daemon', 'browser-protocol.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 99');
  db.close();
  await expect(retain([alias(['owner', 'host-b'])], 2)).rejects.toThrow('schema');
  await fs.writeFile(file, 'not a SQLite database');
  await expect(retain([alias(['owner', 'host-b'])], 2)).rejects.toThrow();
  if (process.platform !== 'win32') {
    await fs.chmod(file, 0o644);
    await expect(retain([alias(['owner', 'host-b'])], 2)).rejects.toThrow('Unsafe');
  }
});

it('adds rollback state without changing the schema1 minimum contract', async () => {
  const aliases = [alias(['owner', state.owner, state.listener]), alias(['key', state.keyId, state.listener])];
  await secureDaemonDirectory();
  const filename = path.join(directory, 'daemon', 'browser-protocol.sqlite');
  await fs.writeFile(filename, '', { mode: 0o600 });
  const previous = new DatabaseSync(filename);
  try {
    previous.exec(
      'CREATE TABLE minimum (alias TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version IN (2, 3))) STRICT; PRAGMA user_version = 1'
    );
    const insert = previous.prepare('INSERT INTO minimum(alias, version) VALUES (?, 3)');
    for (const value of aliases) insert.run(value);
  } finally {
    previous.close();
  }
  const pending = await refused(aliases);
  await allowRollback(pending.confirmation, verify(aliases));
  await retain(aliases, 2, state);
  const reopened = new DatabaseSync(filename);
  try {
    expect(reopened.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(reopened.prepare('SELECT version FROM minimum ORDER BY alias').all()).toEqual([
      { version: 3 },
      { version: 3 },
    ]);
  } finally {
    reopened.close();
  }
  await completeV3(aliases);
  await expect(retain(aliases, 2)).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
});

it('binds consent to the displayed transport, host identity and exact refused state', async () => {
  const aliases = [alias(['owner', state.owner, state.listener]), alias(['key', state.keyId, state.listener])];
  await retain(aliases, 3, { ...state, olderHost: false, hostOwner: 'a'.repeat(64), browserProfile: 'chrome' });
  const pending = await refused(aliases);
  expect(pending).toMatchObject({ ...state, hostOwner: 'a'.repeat(64), browserProfile: 'chrome' });
  await expect(
    handleDaemonCli(['relay-rollback', pending.confirmation, '--allow-v2'], {
      configPath: path.join(directory, 'unused.json'),
    })
  ).rejects.toThrow('--acknowledge-risk');
  await allowRollback(pending.confirmation, verify(aliases));
  await retain(aliases.toReversed(), 2, state);
  const moved = { ...state, transportUrl: 'http://127.0.0.1:29002/' };
  await expect(retain(aliases, 2, moved)).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
  await expect(readBrowserProtocolRollback(pending.confirmation)).rejects.toThrow('unknown or expired');
  const fresh = await refused(aliases, moved);
  await expect(allowRollback(fresh.confirmation, verify(aliases, { ...moved, olderHost: false }))).rejects.toThrow(
    'not positively identified'
  );
  await expect(readBrowserProtocolRollback(fresh.confirmation)).rejects.toThrow('unknown or expired');
});

const aliasesFor = (owner: string, keyId: string, listener: string) => [
  alias(['canonical-owner', owner]),
  alias(['credential-key', keyId]),
  alias(['owner', owner, listener]),
  alias(['key', keyId, listener]),
];

it('carries minimum3 through refused key rotation and later owner/listener changes', async () => {
  await retain(aliasesFor('host-a', 'key-1', 'relay:18797'), 3, { ...state, keyId: 'key-1' });
  const moved = { ...state, keyId: 'key-2', listener: 'relay:19000', transportUrl: 'http://127.0.0.1:29002/' };
  await expect(retain(aliasesFor('host-a', 'key-2', moved.listener), 2, moved)).rejects.toMatchObject({
    code: 'browser_protocol_minimum',
  });
  await expect(
    retain(aliasesFor('new-path', 'key-2', 'relay:19001'), 2, { ...moved, owner: 'new-path', listener: 'relay:19001' })
  ).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
  await retain(aliasesFor('separate-host', 'separate-key', 'relay:19002'), 2, {
    ...state,
    owner: 'separate-host',
    keyId: 'separate-key',
    listener: 'relay:19002',
  });
});

it('expires and revokes approvals without losing minima or leaving stale records', async () => {
  const aliases = [alias(['owner', state.owner, state.listener]), alias(['key', state.keyId, state.listener])];
  await retain(aliases, 3, state);
  let pending = await refused(aliases);
  await allowRollback(pending.confirmation, verify(aliases));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(pending.expiresAt + 1);
  await expect(readBrowserProtocolRollback(pending.confirmation)).rejects.toThrow('unknown or expired');
  pending = await refused(aliases);
  await allowRollback(pending.confirmation, verify(aliases));
  await revokeBrowserProtocolRollback(pending.confirmation);
  await expect(readBrowserProtocolRollback(pending.confirmation)).rejects.toThrow('unknown or expired');
  pending = await refused(aliases);
  await retain(aliases, 3, { ...state, olderHost: false });
  await expect(allowRollback(pending.confirmation, verify(aliases))).rejects.toThrow('unknown or expired');
  const db = new DatabaseSync(path.join(directory, 'daemon', 'browser-protocol.sqlite'));
  try {
    for (const table of ['rollback', 'rollback_alias', 'rollback_state'])
      expect(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count).toBe(0);
    expect(db.prepare('SELECT version FROM minimum ORDER BY alias').all()).toEqual([{ version: 3 }, { version: 3 }]);
  } finally {
    db.close();
  }
});
