import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { daemonRunDir, secureDaemonDirectory } from './paths.js';

const ROLLBACK_LIFETIME_MS = 60 * 60 * 1000;
const BROWSER_PROTOCOL_STATE_SCHEMA = 3;

export interface BrowserProtocolRelationship {
  readonly transportUrl: string;
  readonly owner: string;
  readonly profile: string;
  readonly keyId: string;
  readonly listener: string;
  readonly hostOwner?: string;
  readonly browserProfile?: string;
  readonly olderHost: boolean;
  readonly unresolved?: boolean;
}

export interface BrowserProtocolRollback extends BrowserProtocolRelationship {
  readonly aliases: readonly string[];
  readonly confirmation: string;
  readonly expiresAt: number;
}

export class BrowserProtocolStateError extends Error {
  readonly code = 'browser_protocol_state_unsupported';
  constructor(schema: number) {
    super(
      `Browser relay protocol state schema ${schema} is unsupported. The database was left unchanged and no request was dispatched. Preserve browser-protocol.sqlite for deliberate recovery with its creating build.`
    );
  }
}

export class BrowserProtocolMinimumError extends Error {
  readonly code = 'browser_protocol_minimum';
  constructor(readonly rollback?: BrowserProtocolRollback) {
    super(
      'This OpenClaw relationship requires Browser Relay Authentication v3. Restore or update the intended host, or configure a genuinely separate old host. Authentication was not retried with v2.' +
        (rollback
          ? ` Refused target ${JSON.stringify({ transportUrl: rollback.transportUrl, owner: rollback.owner, profile: rollback.profile, keyId: rollback.keyId, listener: rollback.listener, hostOwner: rollback.hostOwner, browserProfile: rollback.browserProfile })}. Until ${new Date(rollback.expiresAt).toISOString()}, confirm this exact state with "mcporter daemon relay-rollback ${rollback.confirmation} --allow-v2 --acknowledge-risk"; revoke with "mcporter daemon relay-rollback ${rollback.confirmation} --revoke".`
          : ' A trusted current descriptor for the intended target is required before rollback can be offered.')
    );
  }
}

/** Stable SHA-256 map keys for non-secret owner paths, public key IDs and listener labels, not password verifiers. */
export function browserProtocolAlias(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function stateKey(aliases: readonly string[], state: BrowserProtocolRelationship): string {
  return browserProtocolAlias([
    state.transportUrl,
    state.owner,
    state.profile,
    state.keyId,
    state.listener,
    state.hostOwner ?? '',
    state.browserProfile ?? '',
    ...new Set(aliases.toSorted()),
  ]);
}

function removeRelated(db: DatabaseSync, aliases: readonly string[], except = ''): void {
  const remove = db.prepare(
    'DELETE FROM rollback WHERE relationship != ? AND relationship IN (SELECT relationship FROM rollback_alias WHERE alias = ?)'
  );
  for (const alias of new Set(aliases)) remove.run(except, alias);
}

function retainedIdentity(db: DatabaseSync, state: BrowserProtocolRelationship): BrowserProtocolRelationship {
  const aliases = [
    browserProtocolAlias(['canonical-owner', state.owner]),
    browserProtocolAlias(['credential-key', state.keyId]),
  ];
  const read = db.prepare('SELECT host_owner, browser_profile FROM relay_identity WHERE alias = ?');
  const known = read.get(aliases[0]!) ?? read.get(aliases[1]!);
  const resolved =
    state.hostOwner && state.browserProfile
      ? state
      : known
        ? { ...state, hostOwner: String(known.host_owner), browserProfile: String(known.browser_profile) }
        : state;
  if (resolved.hostOwner && resolved.browserProfile) {
    const write = db.prepare(
      'INSERT INTO relay_identity(alias, host_owner, browser_profile) VALUES (?, ?, ?) ON CONFLICT(alias) DO UPDATE SET host_owner = excluded.host_owner, browser_profile = excluded.browser_profile'
    );
    for (const alias of aliases) write.run(alias, resolved.hostOwner, resolved.browserProfile);
  }
  return resolved;
}

function minimumVersion(db: DatabaseSync, aliases: readonly string[]): 2 | 3 {
  const read = db.prepare('SELECT version FROM minimum WHERE alias = ?');
  let required: 2 | 3 = 2;
  for (const alias of new Set(aliases)) {
    const stored = Number(read.get(alias)?.version ?? 2);
    if (stored !== 2 && stored !== 3) throw new Error('Invalid browser protocol minimum.');
    if (stored === 3) required = 3;
  }
  return required;
}

export async function readBrowserProtocolMinimum(aliases: readonly string[]): Promise<2 | 3> {
  let required: 2 | 3 = 2;
  await withProtocolState((db) => {
    required = minimumVersion(db, aliases);
  });
  return required;
}

/** Commit the trusted requirement before any connection or browser action is exposed. */
export async function retainBrowserProtocolMinimum(
  aliases: readonly string[],
  version: 2 | 3,
  state?: BrowserProtocolRelationship
): Promise<void> {
  let rejected = false;
  let rollback: BrowserProtocolRollback | undefined;
  await withProtocolState((db) => {
    if (state) state = retainedIdentity(db, state);
    const required = Math.max(version, minimumVersion(db, aliases));
    if (version === 3 || !state?.olderHost) removeRelated(db, aliases);
    if (required > version) {
      rejected = true;
    }
    if (required > version && state?.olderHost && !state.unresolved) {
      const relationship = stateKey(aliases, state);
      removeRelated(db, aliases, relationship);
      let existing = db
        .prepare('SELECT confirmation, expires_at, allowed FROM rollback WHERE relationship = ?')
        .get(relationship);
      if (!existing) {
        const confirmation = randomBytes(32).toString('hex');
        const expiresAt = Date.now() + ROLLBACK_LIFETIME_MS;
        const context = JSON.stringify({ ...state, aliases: [...new Set(aliases)].toSorted() });
        db.prepare(
          'INSERT INTO rollback(relationship, allowed, confirmation, context, expires_at) VALUES (?, 0, ?, ?, ?)'
        ).run(relationship, confirmation, context, expiresAt);
        const remember = db.prepare('INSERT INTO rollback_alias(relationship, alias) VALUES (?, ?)');
        for (const alias of new Set(aliases)) remember.run(relationship, alias);
        existing = { confirmation, expires_at: expiresAt, allowed: 0 };
      }
      rollback = {
        ...state,
        aliases: [...new Set(aliases)].toSorted(),
        confirmation: String(existing.confirmation),
        expiresAt: Number(existing.expires_at),
      };
      rejected = existing.allowed !== 1;
    }
    const write = db.prepare(
      'INSERT INTO minimum(alias, version) VALUES (?, ?) ON CONFLICT(alias) DO UPDATE SET version = max(minimum.version, excluded.version)'
    );
    for (const alias of new Set(aliases)) {
      write.run(alias, required);
    }
  });
  if (rejected) throw new BrowserProtocolMinimumError(rollback);
}

export async function readBrowserProtocolRollback(confirmation: string): Promise<BrowserProtocolRollback> {
  if (!/^[0-9a-f]{64}$/u.test(confirmation)) throw new Error('Invalid relay rollback confirmation.');
  let result: BrowserProtocolRollback | undefined;
  await withProtocolState((db) => {
    const row = db.prepare('SELECT context, expires_at FROM rollback WHERE confirmation = ?').get(confirmation);
    if (row)
      result = {
        ...JSON.parse(String(row.context)),
        confirmation,
        expiresAt: Number(row.expires_at),
      } as BrowserProtocolRollback;
  });
  if (!result)
    throw new Error('Relay rollback is unknown or expired. Retry the intended host to obtain its current refusal.');
  return result;
}

export async function allowBrowserProtocolRollback(
  confirmation: string,
  verify?: (state: BrowserProtocolRollback) => Promise<boolean>
): Promise<void> {
  const state = await readBrowserProtocolRollback(confirmation);
  if (!verify || !(await verify(state))) {
    await revokeBrowserProtocolRollback(confirmation);
    throw new Error(
      'The refused relay state changed or the intended host is not positively identified as older. Retry the intended host.'
    );
  }
  await withProtocolState((db) => {
    if (
      db
        .prepare('UPDATE rollback SET allowed = 1 WHERE confirmation = ? AND expires_at = ?')
        .run(confirmation, state.expiresAt).changes !== 1
    )
      throw new Error('Relay rollback changed or expired during confirmation. Retry the intended host.');
  });
}

export async function revokeBrowserProtocolRollback(confirmation: string): Promise<void> {
  await withProtocolState((db) => {
    db.prepare('DELETE FROM rollback WHERE confirmation = ?').run(confirmation);
  });
}

export async function matchesBrowserProtocolRollback(
  expected: BrowserProtocolRollback,
  aliases: readonly string[],
  actual: BrowserProtocolRelationship
): Promise<boolean> {
  let matches = false;
  await withProtocolState((db) => {
    matches =
      actual.olderHost &&
      !actual.unresolved &&
      stateKey(expected.aliases, expected) === stateKey(aliases, retainedIdentity(db, actual));
  });
  return matches;
}

export async function completeBrowserProtocolV3(aliases: readonly string[]): Promise<void> {
  await withProtocolState((db) => removeRelated(db, aliases));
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
    const schema = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (schema !== 0 && schema !== BROWSER_PROTOCOL_STATE_SCHEMA) throw new BrowserProtocolStateError(schema);
    if (schema === 0) {
      if (db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) throw new BrowserProtocolStateError(schema);
      db.exec(
        [
          'CREATE TABLE minimum (alias TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version IN (2, 3))) STRICT',
          'CREATE TABLE rollback (relationship TEXT PRIMARY KEY, allowed INTEGER NOT NULL CHECK(allowed IN (0, 1)), confirmation TEXT NOT NULL UNIQUE, context TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT',
          'CREATE TABLE rollback_alias (relationship TEXT NOT NULL, alias TEXT NOT NULL, PRIMARY KEY(relationship, alias)) STRICT',
          'CREATE TABLE relay_identity (alias TEXT PRIMARY KEY, host_owner TEXT NOT NULL, browser_profile TEXT NOT NULL) STRICT',
          `PRAGMA user_version = ${BROWSER_PROTOCOL_STATE_SCHEMA}`,
        ].join('; ')
      );
    }
    db.prepare('DELETE FROM rollback WHERE expires_at <= ?').run(Date.now());
    db.exec('DELETE FROM rollback_alias WHERE relationship NOT IN (SELECT relationship FROM rollback)');
    operation(db);
    db.exec('DELETE FROM rollback_alias WHERE relationship NOT IN (SELECT relationship FROM rollback)');
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}
