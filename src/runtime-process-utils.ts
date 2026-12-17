import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { Transport } from '@modelcontextprotocol/client';
import type { Logger } from './logging.js';
import { isProcessRunning as isProcessAlive } from './process-utils.js';

export interface CloseTransportAndWaitOptions {
  readonly throwOnCloseError?: boolean;
  readonly close?: () => Promise<void>;
  readonly requireRetirement?: boolean;
  readonly processTree?: TransportProcessTree;
}

export interface TransportProcessTree {
  readonly pid: number | null;
  readonly targets: readonly number[];
}

export async function captureTransportProcessTree(transport: Transport): Promise<TransportProcessTree> {
  const pid = getTransportPid(transport);
  return { pid, targets: pid ? await collectProcessTreePids(pid) : [] };
}

// closeTransportAndWait closes transports and ensures backing processes exit cleanly.
export async function closeTransportAndWait(
  logger: Logger,
  transport: Transport & { close(): Promise<void> },
  options: CloseTransportAndWaitOptions = {}
): Promise<void> {
  const processTree = options.processTree ?? (await captureTransportProcessTree(transport));
  const pidBeforeClose = processTree.pid;
  const targetsBeforeClose = processTree.targets;
  let closeError: unknown;
  let closeSettled = false;
  const closePromise = (options.close ?? (() => transport.close()))()
    .catch((error: unknown) => {
      closeError = error;
      if (!options.throwOnCloseError) {
        logger.warn(`Failed to close transport cleanly: ${(error as Error).message}`);
      }
    })
    .finally(() => {
      closeSettled = true;
    });

  if (pidBeforeClose) {
    destroyTransportStreams(transport);
    await ensureProcessTreeTerminated(logger, pidBeforeClose, targetsBeforeClose, options.requireRetirement);
    if (!closeSettled) {
      await Promise.race([closePromise, delay(100)]);
    }
  } else {
    await closePromise;
  }

  if (closeError && options.throwOnCloseError) {
    if (options.requireRetirement)
      throw Object.assign(new Error('Transport retirement failed.', { cause: closeError }), {
        code: 'transport_retirement_failed',
      });
    throw closeError;
  }
}

function getTransportPid(transport: Transport & { pid?: number | null }): number | null {
  if ('pid' in transport) {
    const candidate = transport.pid;
    if (typeof candidate === 'number' && candidate > 0) {
      return candidate;
    }
  }
  return null;
}

async function ensureProcessTreeTerminated(
  logger: Logger,
  rootPid: number,
  capturedTargets: readonly number[] = [],
  requireRetirement = false
): Promise<void> {
  let targets = uniquePids([...capturedTargets, ...(await collectProcessTreePids(rootPid))]);
  if (targets.length === 0 || (await waitForTreeExit(targets, 700))) {
    return;
  }

  const termDenied = sendSignalToTargets(targets, 'SIGTERM');
  targets = uniquePids([...targets, ...(await collectProcessTreePids(rootPid))]);
  if (await waitForTreeExit(targets, 700, termDenied)) {
    return;
  }

  targets = uniquePids([...targets, ...(await collectProcessTreePids(rootPid))]);
  const killDenied = sendSignalToTargets(targets, 'SIGKILL');
  if (await waitForTreeExit(targets, 500, killDenied)) {
    return;
  }

  if (requireRetirement)
    throw Object.assign(new Error('Transport process retirement could not be verified.'), {
      code: 'transport_retirement_failed',
    });
  logger.warn(`Process tree rooted at pid=${rootPid} did not exit after SIGKILL.`);
}

function uniquePids(pids: readonly number[]): number[] {
  return [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
}

function destroyTransportStreams(transport: Transport): void {
  const candidate = transport as Transport & Record<'stdin' | 'stdout' | 'stderr', unknown>;
  for (const key of ['stdin', 'stdout', 'stderr'] as const) {
    try {
      const stream = candidate[key] as { destroy?: () => void } | null | undefined;
      stream?.destroy?.();
    } catch {
      // Best-effort cleanup for public stream surfaces exposed by the transport.
    }
  }
}

function processErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error && 'code' in error ? error.code : undefined;
}

function sendSignalToTargets(pids: number[], signal: NodeJS.Signals): Map<number, unknown> {
  const denied = new Map<number, unknown>();
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      const code = processErrorCode(error);
      if (code === 'ESRCH') continue;
      if (process.platform !== 'win32' || code !== 'EPERM') throw error;
      // Windows can deny termination while a process is exiting. Keep the original
      // denial until the existing grace period confirms that this PID is gone.
      denied.set(pid, error);
    }
  }
  return denied;
}

async function listDescendantPids(rootPid: number): Promise<number[]> {
  if (!isProcessAlive(rootPid)) {
    return [];
  }
  if (process.platform === 'win32') {
    return listDescendantPidsWindows(rootPid);
  }

  try {
    // FreeBSD ps treats a comma list with '=' as one column's custom header.
    const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=']);
    const children = new Map<number, number[]>();
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const [pidText, ppidText] = trimmed.split(/\s+/, 2);
      const pid = Number.parseInt(pidText ?? '', 10);
      const ppid = Number.parseInt(ppidText ?? '', 10);
      if (!Number.isFinite(pid) || !Number.isFinite(ppid)) {
        continue;
      }
      const bucket = children.get(ppid) ?? [];
      bucket.push(pid);
      children.set(ppid, bucket);
    }

    return collectDescendantsFromChildren(rootPid, children);
  } catch {
    return [];
  }
}

async function listDescendantPidsWindows(rootPid: number): Promise<number[]> {
  try {
    const powershellScript =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress';
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', powershellScript]);
    const trimmed = stdout.trim();
    if (!trimmed) {
      return [];
    }
    const parsed = JSON.parse(trimmed) as
      | { ProcessId?: number; ParentProcessId?: number }
      | Array<{ ProcessId?: number; ParentProcessId?: number }>;
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    const children = new Map<number, number[]>();
    for (const entry of entries) {
      const pidCandidate = entry?.ProcessId;
      const ppidCandidate = entry?.ParentProcessId;
      if (typeof pidCandidate !== 'number' || typeof ppidCandidate !== 'number') {
        continue;
      }
      const pid = Number.isFinite(pidCandidate) ? pidCandidate : undefined;
      const ppid = Number.isFinite(ppidCandidate) ? ppidCandidate : undefined;
      if (pid === undefined || ppid === undefined) {
        continue;
      }
      const bucket = children.get(ppid) ?? [];
      bucket.push(pid);
      children.set(ppid, bucket);
    }
    return collectDescendantsFromChildren(rootPid, children);
  } catch {
    return [];
  }
}

function execFileAsync(command: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function collectProcessTreePids(rootPid: number): Promise<number[]> {
  const descendants = await listDescendantPids(rootPid);
  return [...descendants, rootPid];
}

function collectDescendantsFromChildren(rootPid: number, children: Map<number, number[]>): number[] {
  const result: number[] = [];
  const queue = [...(children.get(rootPid) ?? [])];
  const seen = new Set<number>(queue);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      continue;
    }
    result.push(current);
    for (const child of children.get(current) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return result;
}

export const __testHooks = {
  listDescendantPids,
};

async function waitForTreeExit(
  pids: number[],
  durationMs: number,
  denied?: ReadonlyMap<number, unknown>
): Promise<boolean> {
  const deadline = Date.now() + durationMs;
  const pending = new Set(pids);
  while (true) {
    for (const pid of pending) {
      if (!denied?.has(pid)) {
        if (!isProcessAlive(pid)) pending.delete(pid);
        continue;
      }
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (processErrorCode(error) === 'ESRCH') pending.delete(pid);
      }
    }
    if (pending.size === 0) return true;
    if (Date.now() >= deadline) {
      for (const pid of pending) {
        if (denied?.has(pid)) throw denied.get(pid);
      }
      return false;
    }
    const remaining = Math.max(10, Math.min(100, deadline - Date.now()));
    await delay(remaining);
  }
}
