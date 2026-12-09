import { privateFixtureDirectory, removePrivateFixtureDirectory } from './helpers/private-directory.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  allowBrowserProtocolRollback as allowRollback,
  browserProtocolAlias as alias,
  completeBrowserProtocolV3 as completeV3,
  retainBrowserProtocolMinimum as retain,
} from '../src/daemon/browser-protocol-minimum.js';
import { handleDaemonCli } from '../src/cli/daemon-command.js';

let directory: string;
beforeEach(async () => {
  directory = await privateFixtureDirectory('relay-minimum-');
  vi.stubEnv('MCPORTER_DAEMON_DIR', directory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await removePrivateFixtureDirectory(directory);
});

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

it('allows only a refused exact relationship and clears it on successful v3 without erasing history', async () => {
  const owner = alias(['owner', 'host-a', 'relay:18797']);
  const key = alias(['key', 'old', 'relay:18797']);
  const aliases = [owner, key];
  const relationship = alias(aliases.toSorted());
  await retain(aliases, 3);
  await expect(allowRollback(relationship)).rejects.toThrow('Unknown relay relationship');
  await expect(retain(aliases, 2)).rejects.toThrow(`relay-rollback ${relationship}`);
  const options = { configPath: path.join(directory, 'unused.json') };
  await expect(handleDaemonCli(['relay-rollback', relationship, '--allow-v2'], options)).rejects.toThrow(
    '--acknowledge-risk'
  );
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await handleDaemonCli(['relay-rollback', relationship, '--allow-v2', '--acknowledge-risk'], options);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Warning:'));
  } finally {
    warning.mockRestore();
    log.mockRestore();
  }
  await retain(aliases.toReversed(), 2);
  await expect(retain([owner, alias(['key', 'rotated', 'relay:18797'])], 2)).rejects.toMatchObject({
    code: 'browser_protocol_minimum',
  });
  await expect(retain([key], 2)).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
  const db = new DatabaseSync(path.join(directory, 'daemon', 'browser-protocol.sqlite'));
  try {
    expect(db.prepare('SELECT version FROM minimum WHERE alias = ?').get(key)?.version).toBe(3);
  } finally {
    db.close();
  }
  await retain(aliases, 3);
  await retain(aliases, 2);
  await completeV3([owner, alias(['key', 'rotated', 'relay:18797'])]);
  await expect(retain(aliases, 2)).rejects.toMatchObject({ code: 'browser_protocol_minimum' });
});
