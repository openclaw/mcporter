import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Only the test owners consume this override; production daemon paths are unchanged. */
export function privateFixtureRoot(): string {
  const override = process.env.MCPORTER_TEST_TEMP_ROOT?.trim();
  if (override) {
    if (!path.isAbsolute(override) || !syncFs.statSync(override).isDirectory())
      throw new Error('MCPORTER_TEST_TEMP_ROOT must name an existing absolute directory.');
    return override;
  }
  if (process.platform === 'win32') return os.tmpdir();
  try {
    syncFs.accessSync('/tmp', syncFs.constants.W_OK);
    return '/tmp';
  } catch {
    return os.tmpdir();
  }
}

function recordGeneration(event: 'created' | 'removed', directory: string): void {
  const log = process.env.MCPORTER_TEST_TEMP_LOG?.trim();
  if (!log) return;
  syncFs.appendFileSync(log, `${JSON.stringify({ event, directory, pid: process.pid })}\n`, { mode: 0o600 });
}

export function privateFixtureDirectorySync(prefix: string): string {
  const directory = syncFs.mkdtempSync(path.join(privateFixtureRoot(), prefix));
  recordGeneration('created', directory);
  return directory;
}

export async function privateFixtureDirectory(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(privateFixtureRoot(), prefix));
  recordGeneration('created', directory);
  return directory;
}

/** Call only after the fixture's consumers have joined. */
export function removePrivateFixtureDirectorySync(directory: string): void {
  syncFs.rmSync(directory, { recursive: true, force: true });
  recordGeneration('removed', directory);
}

export async function removePrivateFixtureDirectory(directory: string): Promise<void> {
  await fs.rm(directory, { recursive: true, force: true });
  recordGeneration('removed', directory);
}
