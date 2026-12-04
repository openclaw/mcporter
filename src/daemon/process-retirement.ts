import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
export interface ProcessIdentity {
  pid: number;
  parent: number;
  owner: string;
  born: string;
}
interface ProcessObservation extends Omit<ProcessIdentity, 'owner' | 'born'> {
  owner: string | null;
  born: string | null;
}
interface Inventory {
  owner: string;
  processes: ProcessObservation[];
}
interface ObservationRequest {
  pids: readonly number[];
  tree: boolean;
  resolve(inventory: Inventory): void;
  reject(error: unknown): void;
}
const MAX_TARGETS = 256;
const MAX_TREE = 1024;
let pending: ObservationRequest[] = [];

export class ProcessObservationError extends Error {
  readonly code = 'process_observation_failed';
}

function observationFailure(detail: string): ProcessObservationError {
  return new ProcessObservationError(
    `Windows process observation ${detail}; retirement remains blocked. Check Windows process query access and retry.`
  );
}

const sid = (candidate: unknown) => typeof candidate === 'string' && /^S-\d+(?:-\d+)+$/.test(candidate);

function decodeWindowsInventory(stdout: string): Inventory {
  let value: Inventory & { version?: number };
  try {
    value = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  } catch {
    throw observationFailure('returned invalid or empty JSON');
  }
  if (
    !value ||
    value.version !== 1 ||
    !sid(value.owner) ||
    !Array.isArray(value.processes) ||
    value.processes.length > MAX_TREE
  )
    throw observationFailure('returned an invalid completion envelope');
  const seen = new Set<number>();
  for (const item of value.processes) {
    if (
      !item ||
      !Number.isSafeInteger(item.pid) ||
      item.pid <= 0 ||
      seen.has(item.pid) ||
      !Number.isSafeInteger(item.parent) ||
      item.parent < 0 ||
      (item.owner !== null && !sid(item.owner)) ||
      (item.born !== null &&
        (typeof item.born !== 'string' ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(item.born) ||
          !Number.isFinite(Date.parse(item.born))))
    )
      throw observationFailure('returned an invalid process identity');
    seen.add(item.pid);
  }
  return value;
}

async function windowsInventory(requests: readonly ObservationRequest[]): Promise<Inventory> {
  const roots = [...new Set(requests.filter((r) => r.tree).flatMap((r) => r.pids))];
  const targets = [...new Set(requests.flatMap((r) => r.pids))];
  try {
    const { observeWindowsProcesses } = await import('./win32-native.js');
    return decodeWindowsInventory(JSON.stringify(await observeWindowsProcesses(targets, roots)));
  } catch {
    throw observationFailure('failed');
  }
}

export async function processInventory(pids: readonly number[], tree = false): Promise<Inventory> {
  if (!pids.length || pids.length > MAX_TARGETS || pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0))
    throw new Error('Invalid process observation targets.');
  if (process.platform === 'win32') {
    return new Promise((resolve, reject) => {
      pending.push({ pids: [...pids], tree, resolve, reject });
      if (pending.length !== 1) return;
      queueMicrotask(() => {
        // Do not join a query already in flight: it can predate a caller's process identity.
        const requests = pending;
        pending = [];
        let batch: ObservationRequest[] = [];
        let count = 0;
        const run = (group: ObservationRequest[]) => {
          void windowsInventory(group).then(
            (inventory) => {
              for (const request of group) request.resolve(inventory);
            },
            (error: unknown) => {
              for (const request of group) request.reject(error);
            }
          );
        };
        for (const request of requests) {
          if (count + request.pids.length > MAX_TARGETS) {
            run(batch);
            batch = [];
            count = 0;
          }
          batch.push(request);
          count += request.pids.length;
        }
        run(batch);
      });
    });
  }
  // FreeBSD ps treats a comma list with '=' as one column's custom header.
  // Request each column separately so ownership and start identity remain observable.
  const { stdout } = await exec('ps', ['-axo', 'pid=', '-o', 'ppid=', '-o', 'uid=', '-o', 'lstart='], {
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
  });
  const processes = stdout
    .trim()
    .split('\n')
    .map((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(.+)$/.exec(line);
      if (!match) throw new Error('Invalid process observation; retirement remains blocked.');
      return { pid: Number(match[1]), parent: Number(match[2]), owner: match[3]!, born: match[4]!.trim() };
    });
  return { owner: String(process.getuid?.()), processes };
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LSTART = /^\s*\d+\s+[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d\d:\d\d:\d\d) (\d{4})\s*$/;

/** Parses one `pid lstart` row printed in the C locale and UTC; anything that is not a real instant is rejected. */
function parseStartRow(line: string): number | undefined {
  const [, month, day, time, year] = LSTART.exec(line) ?? [];
  const index = MONTHS.indexOf(month ?? '');
  if (index < 0) return undefined;
  const iso = `${year}-${String(index + 1).padStart(2, '0')}-${day!.padStart(2, '0')}T${time}.000Z`;
  const started = Date.parse(iso);
  // Round-tripping rejects normalised impossibilities such as Apr 31 or 99:00:00.
  return Number.isFinite(started) && new Date(started).toISOString() === iso ? started : undefined;
}

/**
 * When the processes now holding these PIDs started (epoch ms). A PID whose start cannot be observed is
 * absent from the result. POSIX reads lstart in the C locale and UTC so it can be parsed; processInventory
 * keeps the caller's environment because retirement markers compare its start strings verbatim.
 */
export async function processStartTimes(pids: readonly number[]): Promise<Map<number, number>> {
  const started = new Map<number, number>();
  const unique = [...new Set(pids)];
  try {
    for (let offset = 0; offset < unique.length; offset += MAX_TARGETS) {
      const batch = unique.slice(offset, offset + MAX_TARGETS);
      if (process.platform === 'win32') {
        for (const item of (await processInventory(batch)).processes) {
          const born = item.born ? Date.parse(item.born) : Number.NaN;
          if (batch.includes(item.pid) && Number.isFinite(born)) started.set(item.pid, born);
        }
        continue;
      }
      const { stdout } = await exec('ps', ['-o', 'pid=', '-o', 'lstart=', '-p', batch.join(',')], {
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      });
      const rows = new Map<number, number | undefined>();
      const repeated = new Set<number>();
      for (const line of stdout.split('\n')) {
        const pid = Number(/^\s*(\d+)(?:\s|$)/.exec(line)?.[1]);
        if (!batch.includes(pid)) continue;
        if (rows.has(pid)) repeated.add(pid);
        rows.set(pid, parseStartRow(line));
      }
      // A repeated PID is ambiguous whatever its rows say; leave it unobserved rather than pick one.
      for (const [pid, ms] of rows) if (ms !== undefined && !repeated.has(pid)) started.set(pid, ms);
    }
  } catch {
    // Unobservable start times leave callers on their conservative path.
  }
  return started;
}
export async function ownedProcessTree(pid: number): Promise<ProcessIdentity[]> {
  const inventory = await processInventory([pid], true);
  const root = inventory.processes.find((p) => p.pid === pid);
  if (!root || !root.born || root.owner !== inventory.owner)
    throw new Error('Legacy daemon process ownership could not be verified.');
  const result = [root as ProcessIdentity];
  const visited = new Set([pid]);
  const frontier = [pid];
  for (const parent of frontier)
    for (const p of inventory.processes)
      if (p.parent === parent && !visited.has(p.pid)) {
        if (!p.born || !p.owner) throw new Error('Legacy child ownership could not be verified.');
        visited.add(p.pid);
        frontier.push(p.pid);
        // setuid helpers such as macOS ps appear under another user; they are not ours to wait for,
        // but anything they started under our user still is.
        if (p.owner === inventory.owner) result.push(p as ProcessIdentity);
      }
  return result;
}
export async function awaitRetirement(identities: readonly ProcessIdentity[]): Promise<void> {
  if (!identities.length) return;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    let alive = false;
    for (let offset = 0; offset < identities.length; offset += MAX_TARGETS) {
      const batch = identities.slice(offset, offset + MAX_TARGETS);
      const { processes } = await processInventory(batch.map((item) => item.pid));
      for (const old of batch) {
        const current = processes.find((item) => item.pid === old.pid);
        if (!current) continue;
        if (!current.born || !current.owner)
          throw new Error('Process ownership could not be verified; retirement remains blocked.');
        if (current.born === old.born.trim()) {
          if (current.owner !== old.owner)
            throw new Error('Process ownership could not be verified; retirement remains blocked.');
          alive = true;
        }
      }
    }
    if (!alive) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Verified legacy processes have not retired; cutover remains blocked. No process was signalled.');
}
