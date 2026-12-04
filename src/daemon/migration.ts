import { ownedProcessTree, awaitRetirement, processStartTimes, type ProcessIdentity } from './process-retirement.js';
import { writeJsonFile } from '../fs-json.js';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isProcessRunning } from '../process-utils.js';
import { mcporterDir } from '../paths.js';
import {
  daemonRunDir,
  secureDaemonDirectory,
  inspectLegacyDaemonDirectory,
  upgradeLegacyDaemonDirectory,
} from './paths.js';
import type { DaemonResponse, StatusResult } from './protocol.js';
import { BrokerError } from './broker.js';

interface Probe {
  readonly result: StatusResult | boolean | null;
  /** Error code when the connection itself failed; absent once anything accepted it or it timed out. */
  readonly refused?: string;
}

function connectDaemon(socketPath: string, method: string): Promise<Probe> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    let done = false;
    let connected = false;
    const finish = (result: StatusResult | boolean | null, refused?: string) => {
      if (!done) {
        done = true;
        socket.destroy();
        resolve({ result, refused });
      }
    };
    socket.setTimeout(1000, () => finish(null));
    socket.on('error', (error: NodeJS.ErrnoException) => finish(null, connected ? undefined : error.code));
    socket.on('connect', () => {
      connected = true;
      socket.write(JSON.stringify({ id: randomUUID(), method, params: {} }));
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      if (buffer.length > 1024 * 1024) {
        finish(null);
        return;
      }
      try {
        const response = JSON.parse(buffer.trim()) as DaemonResponse<StatusResult | boolean>;
        finish(response.ok ? (response.result ?? null) : null);
      } catch {
        /* Incomplete frame. */
      }
    });
    socket.on('end', () => finish(null));
  });
}

export async function probeDaemon(socketPath: string, method = 'status'): Promise<StatusResult | boolean | null> {
  return (await connectDaemon(socketPath, method)).result;
}

function legacyDirectories(): Set<string> {
  const dirs = new Set([daemonRunDir()]);
  if (!process.env.MCPORTER_DAEMON_DIR) dirs.add(path.join(mcporterDir('state'), 'daemon'));
  return dirs;
}

/**
 * Identifies an endpoint left as a crash or reboot leaves it, or returns undefined. On POSIX the probe must
 * be refused by our own socket file: an orderly shutdown unlinks the socket before the host has retired its
 * transports, and Linux also refuses regular files. Windows pipes never outlive their server.
 */
async function abandonedEndpoint(probe: Probe, socketPath: string): Promise<string | undefined> {
  if (process.platform === 'win32') return probe.refused === 'ENOENT' ? 'no pipe' : undefined;
  if (probe.refused !== 'ECONNREFUSED') return undefined;
  // The change time helps distinguish a replacement socket even if the filesystem reuses the freed inode.
  const info = await fs.lstat(socketPath, { bigint: true }).catch(() => undefined);
  if (!info?.isSocket() || info.uid !== BigInt(process.getuid?.() ?? -1)) return undefined;
  return `${info.dev}:${info.ino}:${info.ctimeNs}`;
}

// Legacy hosts record startedAt from inside themselves after starting, so a later observed start for the
// process holding their PID is evidence of reuse. The margin absorbs small wall-clock corrections.
const LEGACY_CLOCK_TOLERANCE_MS = 60_000;

type LegacyDaemon = { pid: number; socketPath: string; verified: boolean };

async function readLegacyMetadata(file: string): Promise<Buffer> {
  const info = await fs.lstat(file);
  if (!info.isFile() || (process.platform !== 'win32' && info.uid !== process.getuid?.()))
    throw new BrokerError(
      'legacy_daemon_unverified',
      'Legacy daemon metadata ownership cannot be verified. Resolve it manually before cutover.'
    );
  return fs.readFile(file);
}

export async function legacyDaemons(onStale?: (notice: string) => void): Promise<LegacyDaemon[]> {
  const result: LegacyDaemon[] = [];
  const suspects: Array<{ entry: LegacyDaemon; file: string; raw: Buffer; startedAt: number; endpoint: string }> = [];
  for (const dir of legacyDirectories()) {
    if (!(await inspectLegacyDaemonDirectory(dir))) continue;
    const files = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of files.filter((file) => /^daemon-[a-f0-9]+\.json$/.test(file))) {
      const file = path.join(dir, name);
      const raw = await readLegacyMetadata(file);
      const data = JSON.parse(raw.toString('utf8')) as { pid: number; socketPath: string; startedAt?: unknown };
      if (!Number.isSafeInteger(data.pid) || data.pid <= 0 || typeof data.socketPath !== 'string')
        throw new BrokerError('legacy_daemon_unverified', 'Malformed legacy metadata requires manual inspection.');
      if (!isProcessRunning(data.pid)) continue;
      const expected =
        process.platform === 'win32'
          ? `\\\\.\\pipe\\mcporter-${name.slice(0, -5)}`
          : path.join(dir, name.replace(/\.json$/, '.sock'));
      const probe: Probe = data.socketPath === expected ? await connectDaemon(expected, 'status') : { result: null };
      const live = probe.result;
      const verified =
        !!live &&
        typeof live === 'object' &&
        live.pid === data.pid &&
        live.socketPath === expected &&
        (live.protocolVersion ?? 1) < 3;
      const entry = { pid: data.pid, socketPath: expected, verified };
      result.push(entry);
      const { startedAt } = data;
      if (!verified && typeof startedAt === 'number' && Number.isSafeInteger(startedAt) && startedAt > 0) {
        const endpoint = await abandonedEndpoint(probe, expected);
        if (endpoint) suspects.push({ entry, file, raw, startedAt, endpoint });
      }
    }
  }
  if (!suspects.length) return result;
  const started = await processStartTimes(suspects.map(({ entry }) => entry.pid));
  const reused = new Set<LegacyDaemon>();
  for (const { entry, file, raw, startedAt, endpoint } of suspects) {
    const current = started.get(entry.pid);
    if (current === undefined || current <= startedAt + LEGACY_CLOCK_TOLERANCE_MS) continue;
    // Recheck just before ignoring it: an old client may have published a new record or bound the socket.
    if (!(await readLegacyMetadata(file).catch(() => undefined))?.equals(raw)) continue;
    const probe = await connectDaemon(entry.socketPath, 'status');
    if ((await abandonedEndpoint(probe, entry.socketPath)) !== endpoint) continue;
    reused.add(entry);
    // Like a record whose PID has exited, a reused one stays in place; nothing is moved or signalled.
    onStale?.(
      `Ignoring stale legacy daemon metadata ${file}: PID ${entry.pid} now belongs to a process started ${new Date(current).toISOString()}, later than the legacy daemon's recorded start (${new Date(startedAt).toISOString()}), and its socket has no listener. The file was left in place; no process was signalled.`
    );
  }
  return result.filter((entry) => !reused.has(entry));
}

export async function assertLegacyDrained(): Promise<void> {
  if (await fs.stat(path.join(daemonRunDir(), 'legacy-retirement.json')).catch(() => undefined))
    throw new BrokerError(
      'legacy_retirement_pending',
      'Legacy retirement is unverified; inspect daemon migrate before cutover.'
    );
  if ((await legacyDaemons()).length)
    throw new BrokerError(
      'legacy_daemon_conflict',
      'Live legacy per-config daemon ownership remains. Upgrade all invoking clients, drain old calls, then run daemon migrate --stop-legacy --confirmed-drained. No process was stopped.'
    );
}

export async function stopVerifiedLegacyDaemons(onStale?: (notice: string) => void): Promise<void> {
  const directories = legacyDirectories();
  // Validate every known directory before upgrading any, including empty/stopped legacy state.
  for (const directory of directories) await inspectLegacyDaemonDirectory(directory);
  for (const directory of directories) await upgradeLegacyDaemonDirectory(directory);
  await secureDaemonDirectory();
  const marker = path.join(daemonRunDir(), 'legacy-retirement.json');
  const pending = await fs
    .readFile(marker, 'utf8')
    .then((raw) => JSON.parse(raw) as { processes: ProcessIdentity[] })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
  if (pending) {
    if (
      !Array.isArray(pending.processes) ||
      pending.processes.length === 0 ||
      !pending.processes.every(
        (p) => Number.isSafeInteger(p.pid) && p.pid > 0 && typeof p.born === 'string' && typeof p.owner === 'string'
      )
    )
      throw new Error('Invalid legacy retirement marker; manual inspection required.');
    await awaitRetirement(pending.processes);
    await fs.unlink(marker);
  }
  const legacy = await legacyDaemons(onStale);
  if (legacy.some((entry) => !entry.verified))
    throw new BrokerError(
      'legacy_daemon_unverified',
      'Legacy process ownership is unverified; no process was stopped.'
    );
  for (const entry of legacy) {
    // Reverify immediately before sending the protocol stop; never signal a metadata PID.
    const live = await probeDaemon(entry.socketPath);
    if (!live || typeof live !== 'object' || live.pid !== entry.pid || live.socketPath !== entry.socketPath)
      throw new BrokerError('legacy_daemon_unverified', 'Legacy owner changed during cutover.');
    const processes = await ownedProcessTree(entry.pid);
    await writeJsonFile(marker, { processes });
    if (!(await probeDaemon(entry.socketPath, 'stop')))
      throw new BrokerError(
        'legacy_stop_failed',
        'Verified legacy daemon did not accept stop; retirement remains blocked.'
      );
    await awaitRetirement(processes);
    await fs.unlink(marker);
  }
}
