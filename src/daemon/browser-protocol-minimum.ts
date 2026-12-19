import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { daemonRunDir, secureDaemonDirectory } from './paths.js';

export class BrowserProtocolMinimumError extends Error {
  readonly code = 'browser_protocol_minimum';
  constructor() {
    super(
      'This OpenClaw relationship requires Browser Relay Authentication v3. Restore or update the intended host, or configure a genuinely separate old host. Authentication was not retried with v2.'
    );
  }
}

/** Non-secret aliases belong to the existing per-user browser owner, not a launcher. */
export function browserProtocolAlias(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Commit the trusted requirement before any connection or browser action is exposed. */
export async function retainBrowserProtocolMinimum(aliases: readonly string[], version: 2 | 3): Promise<void> {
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
    if (schema !== 0 && schema !== 1) throw new Error('Unsupported browser protocol state schema.');
    if (schema === 0) {
      if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().length !== 0)
        throw new Error('Unrecognized browser protocol state.');
      db.exec(
        'CREATE TABLE minimum (alias TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version IN (2, 3))) STRICT; PRAGMA user_version = 1'
      );
    }
    const read = db.prepare('SELECT version FROM minimum WHERE alias = ?');
    const required = Math.max(version, ...aliases.map((alias) => Number(read.get(alias)?.version ?? 2)));
    if (required > version) throw new BrowserProtocolMinimumError();
    const write = db.prepare(
      'INSERT INTO minimum(alias, version) VALUES (?, ?) ON CONFLICT(alias) DO UPDATE SET version = max(minimum.version, excluded.version)'
    );
    for (const alias of new Set(aliases)) write.run(alias, required);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}
