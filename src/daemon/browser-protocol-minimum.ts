import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { daemonRunDir, secureDaemonDirectory } from './paths.js';

export class BrowserProtocolMinimumError extends Error {
  readonly code = 'browser_protocol_minimum';
  constructor(relationship?: string) {
    super(
      'This OpenClaw relationship requires Browser Relay Authentication v3. Restore or update the intended host, or configure a genuinely separate old host. Authentication was not retried with v2.' +
        (relationship
          ? ` For a deliberate temporary rollback, run "mcporter daemon relay-rollback ${relationship} --allow-v2 --acknowledge-risk".`
          : '')
    );
  }
}

/** Non-secret aliases belong to the existing per-user browser owner, not a launcher. */
export function browserProtocolAlias(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Commit the trusted requirement before any connection or browser action is exposed. */
export async function retainBrowserProtocolMinimum(aliases: readonly string[], version: 2 | 3): Promise<void> {
  let rejected = false;
  const relationship = browserProtocolAlias([...new Set(aliases)].toSorted());
  await withProtocolState((db) => {
    const read = db.prepare('SELECT version FROM minimum WHERE alias = ?');
    const required = Math.max(version, ...aliases.map((alias) => Number(read.get(alias)?.version ?? 2)));
    if (required > version) {
      db.prepare('INSERT OR IGNORE INTO rollback(relationship, allowed) VALUES (?, 0)').run(relationship);
      const remember = db.prepare('INSERT OR IGNORE INTO rollback_alias(relationship, alias) VALUES (?, ?)');
      for (const alias of new Set(aliases)) remember.run(relationship, alias);
      rejected = db.prepare('SELECT allowed FROM rollback WHERE relationship = ?').get(relationship)?.allowed !== 1;
      if (rejected) return;
    }
    const write = db.prepare(
      'INSERT INTO minimum(alias, version) VALUES (?, ?) ON CONFLICT(alias) DO UPDATE SET version = max(minimum.version, excluded.version)'
    );
    for (const alias of new Set(aliases)) write.run(alias, required);
  });
  if (rejected) throw new BrowserProtocolMinimumError(relationship);
}

export async function allowBrowserProtocolRollback(relationship: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/u.test(relationship)) throw new Error('Invalid relay relationship identifier.');
  await withProtocolState((db) => {
    if (db.prepare('UPDATE rollback SET allowed = 1 WHERE relationship = ?').run(relationship).changes !== 1)
      throw new Error('Unknown relay relationship. Retry the intended host to obtain its exact rollback command.');
  });
}

export async function completeBrowserProtocolV3(aliases: readonly string[]): Promise<void> {
  await withProtocolState((db) => {
    const remove = db.prepare(
      'DELETE FROM rollback WHERE relationship IN (SELECT relationship FROM rollback_alias WHERE alias = ?)'
    );
    for (const alias of new Set(aliases)) remove.run(alias);
    db.exec('DELETE FROM rollback_alias WHERE relationship NOT IN (SELECT relationship FROM rollback)');
  });
}

async function withProtocolState(operation: (db: DatabaseSync) => void): Promise<void> {
  await secureDaemonDirectory();
  const filename = path.join(daemonRunDir(), 'browser-protocol.sqlite');
  let fd: number;
  try {
    fd = fs.openSync(filename, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    fd = fs.openSync(filename, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  }
  try {
    const info = fs.fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
    )
      throw new Error('Unsafe browser protocol state.');
  } finally {
    fs.closeSync(fd);
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    const schema = db.prepare('PRAGMA user_version').get()?.user_version;
    if (schema !== 0 && schema !== 1 && schema !== 2) throw new Error('Unsupported browser protocol state schema.');
    if (schema === 0) {
      if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().length !== 0)
        throw new Error('Unrecognized browser protocol state.');
      db.exec(
        'CREATE TABLE minimum (alias TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version IN (2, 3))) STRICT; PRAGMA user_version = 1'
      );
    }
    if (schema !== 2)
      db.exec(
        'CREATE TABLE rollback (relationship TEXT PRIMARY KEY, allowed INTEGER NOT NULL CHECK(allowed IN (0, 1))) STRICT; CREATE TABLE rollback_alias (relationship TEXT NOT NULL, alias TEXT NOT NULL, PRIMARY KEY(relationship, alias)) STRICT; PRAGMA user_version = 2'
      );
    operation(db);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}
