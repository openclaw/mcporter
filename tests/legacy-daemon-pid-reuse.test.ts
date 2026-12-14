import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertLegacyDrained, legacyDaemons, stopVerifiedLegacyDaemons } from '../src/daemon/migration.js';
import { daemonRunDir, secureDaemonDirectory } from '../src/daemon/paths.js';
import { processStartTimes } from '../src/daemon/process-retirement.js';
import { privateFixtureDirectory } from './helpers/private-directory.js';
import { budget } from './helpers/timing.js';

// Real process observation by default; tests replace it to control or hide the observed start time.
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const util = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [util.promisify.custom]: execute }) };
});
const realExecFile = promisify(
  (await vi.importActual<typeof import('node:child_process')>('node:child_process')).execFile
);

const DAY = 86_400_000;
const windows = process.platform === 'win32';
const children = new Set<ChildProcess>();
const servers = new Set<net.Server>();
let root: string;
let previousDir: string | undefined;

beforeEach(async () => {
  execute.mockReset().mockImplementation(realExecFile);
  root = await privateFixtureDirectory('mcp-reuse-');
  previousDir = process.env.MCPORTER_DAEMON_DIR;
  process.env.MCPORTER_DAEMON_DIR = root;
  await secureDaemonDirectory();
});

afterEach(async () => {
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  servers.clear();
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit');
    // A child that is already exiting can refuse the message; fall back to ending it directly.
    if (child.connected) child.send('stop', (error) => error && child.kill());
    else child.kill();
    // These are this suite's own fixtures; never leave one behind if it ignores the request.
    const fallback = setTimeout(() => child.kill('SIGKILL'), budget(2_000));
    await exited;
    clearTimeout(fallback);
  }
  children.clear();
  if (previousDir === undefined) delete process.env.MCPORTER_DAEMON_DIR;
  else process.env.MCPORTER_DAEMON_DIR = previousDir;
  await fs.rm(root, { recursive: true, force: true });
});

function legacyPaths() {
  const name = `daemon-${randomBytes(6).toString('hex')}`;
  const socket = windows ? `\\\\.\\pipe\\mcporter-${name}` : path.join(daemonRunDir(), `${name}.sock`);
  return { name, socket, metadata: path.join(daemonRunDir(), `${name}.json`) };
}

/** A process that has nothing to do with mcporter, standing in for whatever inherited the PID. */
async function unrelatedProcess(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  children.add(child);
  await once(child, 'spawn');
  return child;
}

/**
 * What a crashed or rebooted legacy host leaves: on POSIX a socket file with no listener (exiting without
 * close() keeps the file; Node unlinks it only on close()); on Windows no pipe at all.
 */
async function abandonedEndpoint(socket: string): Promise<void> {
  if (windows) return;
  const child = spawn(
    process.execPath,
    ['-e', `require('node:net').createServer().listen(${JSON.stringify(socket)},()=>process.exit(0))`],
    { stdio: 'ignore' }
  );
  await once(child, 'exit');
}

/**
 * A legacy-protocol listener. `self` answers status with its own PID and optionally publishes its record
 * the way legacy hosts do; `other` answers with PID 1, which it does not own; `once` does that and then exits
 * without closing, abandoning its endpoint.
 */
async function legacyListener(socket: string, answer: 'self' | 'other' | 'once', metadata?: string) {
  const reply = `s.end(JSON.stringify({id:r.id,ok:true,result:{pid:${answer === 'self' ? 'process.pid' : '1'},socketPath:${JSON.stringify(socket)},protocolVersion:2,servers:[]}}))`;
  const publish = metadata
    ? `fs.writeFileSync(${JSON.stringify(metadata)},JSON.stringify({pid:process.pid,socketPath:${JSON.stringify(socket)},protocolVersion:2,startedAt:Date.now()}),{mode:384});`
    : '';
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const net=require('node:net'),fs=require('node:fs');
 const server=net.createServer(s=>s.on('data',chunk=>{const r=JSON.parse(chunk);${reply};${answer === 'once' ? 's.on("close",()=>process.exit(0));' : ''}}));
 process.on('message',()=>{server.close();process.disconnect();});
 server.listen(${JSON.stringify(socket)},()=>{${publish}process.send('ready');});`,
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }
  );
  children.add(child);
  const [message] = await once(child, 'message', { signal: AbortSignal.timeout(budget(5_000)) });
  expect(message).toBe('ready');
  return child;
}

async function writeRecord(metadata: string, fields: Record<string, unknown>): Promise<void> {
  await fs.writeFile(metadata, JSON.stringify({ protocolVersion: 2, ...fields }), { mode: 0o600 });
}

function bootedAt(): number {
  return Math.floor(Date.now() - os.uptime() * 1000);
}

function stillRunning(child: ChildProcess): void {
  expect(child.exitCode).toBeNull();
  expect(child.signalCode).toBeNull();
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Reports `pid` as started at `startedMs`, in the platform's own observation format, after `during` runs. */
function observeStart(pid: number, startedMs: number, during?: () => Promise<void>): void {
  execute.mockImplementation(async () => {
    await during?.();
    const at = new Date(startedMs);
    if (windows) {
      const born = at.toISOString().replace(/\.(\d{3})Z$/, '.$10000Z');
      const owner = 'S-1-5-21-1';
      return { stdout: JSON.stringify({ version: 1, owner, processes: [{ pid, parent: 1, owner, born }] }) };
    }
    const time = at.toISOString().slice(11, 19);
    const day = String(at.getUTCDate()).padStart(2, ' ');
    const lstart = `${DAYS[at.getUTCDay()]} ${MONTHS[at.getUTCMonth()]} ${day} ${time} ${at.getUTCFullYear()}`;
    return { stdout: `${pid} ${lstart}\n`, stderr: '' };
  });
}

// Ways to make the start time unobservable, or to leave real observation in place.
function psFails(): void {
  execute.mockRejectedValue(new Error('no ps'));
}
function psLocalized(): void {
  execute.mockImplementation(async (_file: string, args: string[]) => ({
    stdout: `${args.at(-1)} mer.  2 déc. 15:58:03 2026\n`,
    stderr: '',
  }));
}
function psImpossibleDate(): void {
  execute.mockImplementation(async (_file: string, args: string[]) => ({
    stdout: `${args.at(-1)} Thu Apr 31 12:00:00 2026\n`,
    stderr: '',
  }));
}
function realPs(): void {}

describe('legacy metadata whose PID was reused', { timeout: budget(20_000) }, () => {
  it('is ignored in place when a later process holds the PID and the legacy endpoint was abandoned', async () => {
    const { name, socket, metadata } = legacyPaths();
    await abandonedEndpoint(socket);
    const unrelated = await unrelatedProcess();
    const startedAt = Date.now() - DAY;
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt });

    const notices: string[] = [];
    await expect(legacyDaemons((notice) => notices.push(notice))).resolves.toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`${name}.json`);
    expect(notices[0]).toContain(`PID ${unrelated.pid}`);
    expect(notices[0]).toContain(new Date(startedAt).toISOString());
    expect(notices[0]).toMatch(/left in place; no process was signalled/);

    await expect(assertLegacyDrained()).resolves.toBeUndefined();
    await expect(stopVerifiedLegacyDaemons()).resolves.toBeUndefined();
    stillRunning(unrelated);
    await expect(fs.stat(metadata)).resolves.toBeTruthy();
    if (!windows) await expect(fs.lstat(socket)).resolves.toBeTruthy();
  });

  it('is ignored when the record predates the current boot (PID reuse after a reboot)', async () => {
    const { socket, metadata } = legacyPaths();
    await abandonedEndpoint(socket);
    const unrelated = await unrelatedProcess();
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: bootedAt() - 3_600_000 });

    await expect(legacyDaemons()).resolves.toEqual([]);
    await expect(assertLegacyDrained()).resolves.toBeUndefined();
    stillRunning(unrelated);
  });

  it.each([
    { gap: 60_000, ignored: false },
    { gap: 60_001, ignored: true },
  ])('requires a start more than one minute after the record (gap $gap ms)', async ({ gap, ignored }) => {
    const { socket, metadata } = legacyPaths();
    await abandonedEndpoint(socket);
    const unrelated = await unrelatedProcess();
    // Whole seconds, so the POSIX lstart representation is exact.
    const observed = Math.floor(Date.now() / 1000) * 1000 - DAY;
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: observed - gap });
    observeStart(unrelated.pid!, observed);

    await expect(legacyDaemons()).resolves.toEqual(
      ignored ? [] : [{ pid: unrelated.pid, socketPath: socket, verified: false }]
    );
  });
});

describe('legacy metadata that may still name its daemon', { timeout: budget(20_000) }, () => {
  it('keeps a verified legacy host live and running without the migration flags', async () => {
    const { socket, metadata } = legacyPaths();
    const host = await legacyListener(socket, 'self', metadata);

    await expect(legacyDaemons()).resolves.toEqual([{ pid: host.pid, socketPath: socket, verified: true }]);
    await expect(assertLegacyDrained()).rejects.toMatchObject({ code: 'legacy_daemon_conflict' });
    stillRunning(host);
  });

  it('never consults start times for a verified host, even when its record looks stale', async () => {
    const { socket, metadata } = legacyPaths();
    const host = await legacyListener(socket, 'self');
    await writeRecord(metadata, { pid: host.pid, socketPath: socket, startedAt: Date.now() - DAY });

    await expect(legacyDaemons()).resolves.toEqual([{ pid: host.pid, socketPath: socket, verified: true }]);
    expect(execute).not.toHaveBeenCalled();
    stillRunning(host);
  });

  it.each([
    { label: 'after the process started', offset: undefined },
    { label: 'within the clock tolerance before it started', offset: -10_000 },
  ])('stays blocking when the record was written $label', async ({ offset }) => {
    const { socket, metadata } = legacyPaths();
    await abandonedEndpoint(socket);
    const spawnedAt = Date.now();
    const unrelated = await unrelatedProcess();
    const startedAt = offset === undefined ? Date.now() : spawnedAt + offset;
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt });

    await expect(legacyDaemons()).resolves.toEqual([{ pid: unrelated.pid, socketPath: socket, verified: false }]);
    await expect(assertLegacyDrained()).rejects.toMatchObject({ code: 'legacy_daemon_conflict' });
    await expect(stopVerifiedLegacyDaemons()).rejects.toMatchObject({ code: 'legacy_daemon_unverified' });
    stillRunning(unrelated);
  });

  it.skipIf(windows)(
    'stays blocking when the socket file is missing, as during an orderly legacy shutdown',
    async () => {
      // An orderly legacy host unlinks its socket before it has retired its transports.
      const { socket, metadata } = legacyPaths();
      const unrelated = await unrelatedProcess();
      await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: Date.now() - DAY });

      await expect(legacyDaemons()).resolves.toEqual([{ pid: unrelated.pid, socketPath: socket, verified: false }]);
      expect(execute).not.toHaveBeenCalled();
    }
  );

  it('stays blocking while anything listens on the legacy socket, even for a later process', async () => {
    const { socket, metadata } = legacyPaths();
    const listener = await legacyListener(socket, 'other');
    await writeRecord(metadata, { pid: listener.pid, socketPath: socket, startedAt: Date.now() - DAY });

    await expect(legacyDaemons()).resolves.toEqual([{ pid: listener.pid, socketPath: socket, verified: false }]);
    await expect(stopVerifiedLegacyDaemons()).rejects.toMatchObject({ code: 'legacy_daemon_unverified' });
    expect(execute).not.toHaveBeenCalled();
    stillRunning(listener);
  });

  it('stays blocking when the probe reached a listener that abandoned its endpoint right after', async () => {
    const { socket, metadata } = legacyPaths();
    const listener = await legacyListener(socket, 'once');
    const unrelated = await unrelatedProcess();
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: Date.now() - DAY });
    const exited = once(listener, 'exit');

    await expect(legacyDaemons()).resolves.toEqual([{ pid: unrelated.pid, socketPath: socket, verified: false }]);
    await exited;
    expect(execute).not.toHaveBeenCalled();
  });

  it('stays blocking when an old client republishes the record during observation', async () => {
    const { socket, metadata } = legacyPaths();
    await abandonedEndpoint(socket);
    const unrelated = await unrelatedProcess();
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: Date.now() - DAY });
    const republished = JSON.stringify({ pid: unrelated.pid, socketPath: socket, startedAt: Date.now() });
    observeStart(unrelated.pid!, Date.now(), () => fs.writeFile(metadata, republished, { mode: 0o600 }));

    await expect(legacyDaemons()).resolves.toEqual([{ pid: unrelated.pid, socketPath: socket, verified: false }]);
    await expect(fs.readFile(metadata, 'utf8')).resolves.toBe(republished);
  });

  it('stays blocking when something binds the legacy socket during observation', async () => {
    const { socket, metadata } = legacyPaths();
    await abandonedEndpoint(socket);
    const unrelated = await unrelatedProcess();
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: Date.now() - DAY });
    observeStart(unrelated.pid!, Date.now(), async () => {
      if (!windows) await fs.unlink(socket);
      // Drain and end each connection so close() is not left waiting on an unread EOF.
      const server = net.createServer((s) => s.resume().end());
      servers.add(server);
      await new Promise<void>((resolve) => server.listen(socket, resolve));
    });

    await expect(legacyDaemons()).resolves.toEqual([{ pid: unrelated.pid, socketPath: socket, verified: false }]);
  });

  it.skipIf(windows).each([
    {
      label: 'a regular file',
      place: async (socket: string) => {
        await fs.writeFile(socket, '');
      },
    },
    {
      label: 'a symlink to an abandoned socket',
      place: async (socket: string) => {
        const elsewhere = path.join(root, 'elsewhere.sock');
        await abandonedEndpoint(elsewhere);
        await fs.symlink(elsewhere, socket);
      },
    },
  ])('stays blocking when the legacy socket path holds $label', async ({ place }) => {
    const { socket, metadata } = legacyPaths();
    await place(socket);
    const unrelated = await unrelatedProcess();
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: Date.now() - DAY });

    await expect(legacyDaemons()).resolves.toEqual([{ pid: unrelated.pid, socketPath: socket, verified: false }]);
    expect(execute).not.toHaveBeenCalled();
  });

  it.skipIf(windows)('stays blocking when the abandoned socket is replaced during observation', async () => {
    const { socket, metadata } = legacyPaths();
    await abandonedEndpoint(socket);
    const unrelated = await unrelatedProcess();
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: Date.now() - DAY });
    observeStart(unrelated.pid!, Date.now(), async () => {
      // Built beside the original and renamed over it, so the replacement is always a distinct inode.
      const successor = path.join(root, 'successor.sock');
      await abandonedEndpoint(successor);
      await fs.rename(successor, socket);
    });

    await expect(legacyDaemons()).resolves.toEqual([{ pid: unrelated.pid, socketPath: socket, verified: false }]);
  });

  it('stays blocking when the record names a different socket path', async () => {
    const { metadata } = legacyPaths();
    const unrelated = await unrelatedProcess();
    const elsewhere = path.join(root, 'elsewhere.sock');
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: elsewhere, startedAt: Date.now() - DAY });

    await expect(legacyDaemons()).resolves.toMatchObject([{ pid: unrelated.pid, verified: false }]);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'ps fails', startedAt: () => Date.now() - DAY, ps: psFails },
    { label: 'ps output is not a C-locale start time', startedAt: () => Date.now() - DAY, ps: psLocalized },
    { label: 'ps reports an impossible date', startedAt: () => Date.now() - DAY, ps: psImpossibleDate },
    { label: 'the record predates boot but ps fails', startedAt: () => bootedAt() - DAY, ps: psFails },
    { label: 'the record has no startedAt', startedAt: () => undefined, ps: realPs },
    { label: 'startedAt is not an integer timestamp', startedAt: () => '2026-09-29', ps: realPs },
    { label: 'startedAt is negative', startedAt: () => -1, ps: realPs },
  ])('stays blocking when the start time is unobservable: $label', async ({ startedAt, ps }) => {
    const { socket, metadata } = legacyPaths();
    await abandonedEndpoint(socket);
    const unrelated = await unrelatedProcess();
    await writeRecord(metadata, { pid: unrelated.pid, socketPath: socket, startedAt: startedAt() });
    ps();

    await expect(legacyDaemons()).resolves.toEqual([{ pid: unrelated.pid, socketPath: socket, verified: false }]);
    await expect(assertLegacyDrained()).rejects.toMatchObject({ code: 'legacy_daemon_conflict' });
    stillRunning(unrelated);
  });
});

describe('processStartTimes on POSIX', () => {
  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads pid and lstart rows in the C locale and UTC, in one call', async () => {
    // macOS pads the column; the second row is the instant recorded in the original report.
    execute.mockResolvedValue({
      stdout: ' 4242 Wed Dec  2 15:58:03 2026\n 4343 Tue Sep 29 09:49:04 2026        \n',
      stderr: '',
    });
    await expect(processStartTimes([4242, 4343, 4242])).resolves.toEqual(
      new Map([
        [4242, Date.UTC(2026, 11, 2, 15, 58, 3)],
        [4343, Date.UTC(2026, 8, 29, 9, 49, 4)],
      ])
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      'ps',
      ['-o', 'pid=', '-o', 'lstart=', '-p', '4242,4343'],
      expect.objectContaining({ env: expect.objectContaining({ LC_ALL: 'C', TZ: 'UTC0' }) })
    );
  });

  it.each([
    '',
    'garbage',
    '4242 mer.  2 déc. 15:58:03 2026',
    '4242 Wed Foo  2 15:58:03 2026',
    '4242 Thu Apr 31 12:00:00 2026',
    '4242 Wed Dec  2 99:00:00 2026',
    '4242 Wed Dec  2 23:59:60 2026',
    '9999 Wed Dec  2 15:58:03 2026',
    '4242 Wed Dec  2 15:58:03 2026\n4242 Thu Dec  3 15:58:03 2026',
    '4242 Wed Dec  2 15:58:03 2026\n4242 Thu Apr 31 12:00:00 2026',
    '4242 Thu Apr 31 12:00:00 2026\n4242 Wed Dec  2 15:58:03 2026',
    '4242\n4242 Wed Dec  2 15:58:03 2026',
  ])('leaves the PID unobserved for unusable output %j', async (stdout) => {
    execute.mockResolvedValue({ stdout, stderr: '' });
    await expect(processStartTimes([4242])).resolves.toEqual(new Map());
  });

  it('leaves every PID unobserved when ps fails or none of them exists', async () => {
    execute.mockRejectedValue(Object.assign(new Error('Command failed: ps'), { code: 1 }));
    await expect(processStartTimes([4242])).resolves.toEqual(new Map());
  });

  it('observes large PID sets in bounded batches', async () => {
    execute.mockResolvedValue({ stdout: '', stderr: '' });
    await processStartTimes(Array.from({ length: 300 }, (_, index) => index + 1));
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
