import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import path from 'node:path';
import type { ServerDefinition } from './config.js';
import { canonicalizeFilePath, withFileLock } from './fs-json.js';
import { vaultCredentialKeys } from './oauth-vault.js';
import { runtimeEnvironment, runtimeStateDir } from './runtime/environment.js';

// Hold a separate transaction lock across read, redemption and save. The save takes
// the vault write lock itself, so the transaction cannot reuse that lock.
const REFRESH_LOCK_DIR = 'refresh-locks';
const LOCK_LABEL_MAX = 40;
const IDENTITY_HASH_LENGTH = 16;

// Test-only: lets the multi-process suite construct a waiter-timeout case
// inside its budgets. This is not the deferred user-facing setting.
const TIMEOUT_OVERRIDE_ENV = 'MCPORTER_TEST_REFRESH_LOCK_TIMEOUT_MS';

// Lock paths held by the current call chain. The MCP SDK's auth() reads tokens
// through the provider while an outer wrapper already holds the lock, and
// withFileLock is not re-entrant per key, so a nested acquisition would queue
// behind its own holder until the acquisition timeout.
const heldLockPaths = new AsyncLocalStorage<ReadonlySet<string>>();

export interface RefreshLockOptions {
  /** Overrides the acquisition timeout. Test-only; see TIMEOUT_OVERRIDE_ENV. */
  timeoutMs?: number;
}

export function refreshLockDir(): string {
  return path.join(runtimeStateDir('data'), REFRESH_LOCK_DIR);
}

// Cache directories and legacy <name>-oauth aliases can share credentials with the
// vault. Lock every candidate in a stable order, even if it is not the current winner.
export async function refreshLockPaths(definition: ServerDefinition): Promise<string[]> {
  const paths: string[] = [];
  if (definition.tokenCacheDir) {
    const tokenPath = await canonicalizeFilePath(path.join(definition.tokenCacheDir, 'tokens.json'));
    paths.push(lockPathFor(path.basename(path.dirname(tokenPath)), `dir:${tokenPath}`));
  }
  for (const vaultKey of await vaultCredentialKeys(definition)) {
    // Label from the key's own server name, never the calling definition's: a
    // renamed server and its legacy entry must land on one filename for the key
    // they share, or they would take separate locks over one refresh token.
    paths.push(lockPathFor(vaultKey.split('|')[0] ?? '', `vault:${vaultKey}`));
  }
  return [...new Set(paths)].toSorted();
}

export async function withRefreshLock<T>(
  definition: ServerDefinition,
  task: () => Promise<T>,
  options: RefreshLockOptions = {}
): Promise<T> {
  const lockPaths = await refreshLockPaths(definition);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const held = heldLockPaths.getStore();
  const pending = held ? lockPaths.filter((lockPath) => !held.has(lockPath)) : lockPaths;
  if (pending.length === 0) {
    return await task();
  }

  const nextHeld = new Set([...(held ?? []), ...pending]);
  return heldLockPaths.run(nextHeld, () => {
    // Compose inner-to-outer so the first pending path is the outermost lock.
    let run = task;
    for (const lockPath of pending.toReversed()) {
      const inner = run;
      run = () => withFileLock(lockPath, inner, { timeoutMs });
    }
    return run();
  });
}

function resolveTimeoutMs(explicit?: number): number | undefined {
  if (explicit !== undefined) {
    return explicit;
  }
  const raw = runtimeEnvironment()[TIMEOUT_OVERRIDE_ENV];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

// The digest keeps separators in paths and vault keys out of filenames.
function lockPathFor(label: string, identity: string): string {
  const digest = crypto.hash('sha256', identity, 'hex').slice(0, IDENTITY_HASH_LENGTH);
  const safeLabel = filenameSafeLabel(label);
  return path.join(refreshLockDir(), safeLabel.length > 0 ? `${safeLabel}-${digest}` : digest);
}

function filenameSafeLabel(value: string): string {
  return value
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, LOCK_LABEL_MAX);
}
