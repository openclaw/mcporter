import { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    execFile: execFileMock,
  };
});

describe('runtime-process-utils Windows process tree', () => {
  beforeEach(() => {
    vi.resetModules();
    execFileMock.mockReset();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('enumerates Windows descendants without showing a console window', async () => {
    const { __testHooks } = await import('../src/runtime-process-utils.js');
    const rootPid = process.pid;
    const powershellOutput = JSON.stringify([
      { ProcessId: rootPid + 1, ParentProcessId: rootPid },
      { ProcessId: rootPid + 2, ParentProcessId: rootPid + 1 },
      { ProcessId: rootPid + 3, ParentProcessId: 42 },
    ]);

    execFileMock.mockImplementation((command, _args, options, callback) => {
      const cb = typeof options === 'function' ? options : callback;
      if (command === 'powershell.exe') {
        cb?.(null, powershellOutput, '');
      } else {
        cb?.(new Error('unexpected command'));
      }
      return Object.assign(new ChildProcess(), { pid: 1 });
    });

    const descendants = await __testHooks.listDescendantPids(rootPid);
    expect(descendants).toEqual([rootPid + 1, rootPid + 2]);
    expect(execFileMock).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining(['-NoProfile', '-Command', expect.stringContaining('Get-CimInstance')]),
      expect.objectContaining({ encoding: 'utf8', windowsHide: true }),
      expect.any(Function)
    );
  });

  it.each(['linux', 'darwin', 'freebsd'])('parses separate pid and ppid columns from ps on %s', async (platform) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
    const { __testHooks } = await import('../src/runtime-process-utils.js');
    const rootPid = process.pid;
    const psOutput = [
      `${rootPid + 1} ${rootPid}`,
      `${rootPid + 2} ${rootPid + 1}`,
      `${rootPid + 3} 42`,
      'not-a-pid 42',
    ].join('\n');

    execFileMock.mockImplementation((command, _args, options, callback) => {
      const cb = typeof options === 'function' ? options : callback;
      if (command === 'ps') {
        cb?.(null, psOutput, '');
      } else {
        cb?.(new Error('unexpected command'));
      }
      return Object.assign(new ChildProcess(), { pid: 1 });
    });

    const descendants = await __testHooks.listDescendantPids(rootPid);
    expect(descendants).toEqual([rootPid + 1, rootPid + 2]);
    expect(execFileMock).toHaveBeenCalledWith(
      'ps',
      ['-A', '-o', 'pid=', '-o', 'ppid='],
      expect.any(Object),
      expect.any(Function)
    );
    const psArgs = execFileMock.mock.calls.find((call) => call[0] === 'ps')?.[1] as string[];
    expect(psArgs.some((arg) => arg.includes(','))).toBe(false);
  });

  it.each([
    { platform: 'win32', deniedAt: 'SIGTERM', outcome: 'exited', succeeds: true },
    { platform: 'win32', deniedAt: 'SIGTERM', outcome: 'exiting', succeeds: true },
    { platform: 'win32', deniedAt: 'SIGKILL', outcome: 'exiting', succeeds: true },
    { platform: 'win32', deniedAt: 'SIGTERM', outcome: 'alive', succeeds: false },
    { platform: 'win32', deniedAt: 'SIGTERM', outcome: 'denied', succeeds: false },
    { platform: 'linux', deniedAt: 'SIGTERM', outcome: 'exited', succeeds: false },
  ])(
    'handles a $deniedAt EPERM on $platform when the process is $outcome',
    async ({ platform, deniedAt, outcome, succeeds }) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
      const { closeTransportAndWait } = await import('../src/runtime-process-utils.js');
      const rootPid = 42000;
      let signalAttempted = false;
      let probesAfterSignal = 0;
      const permissionError = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
        if (signal === 0) {
          if (!signalAttempted) return true;
          probesAfterSignal += 1;
          if (outcome === 'denied') throw Object.assign(new Error('probe denied'), { code: 'EPERM' });
          if (outcome === 'exited' || (outcome === 'exiting' && probesAfterSignal > 1)) {
            throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          }
          return true;
        }
        if (signal !== deniedAt) return true;
        signalAttempted = true;
        throw permissionError;
      });
      execFileMock.mockImplementation((_command, _args, _options, callback) => {
        callback(null, platform === 'win32' ? '[]' : '', '');
        return Object.assign(new ChildProcess(), { pid: 1 });
      });
      const close = vi.fn().mockResolvedValue(undefined);
      const transport = {
        close,
        start: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockResolvedValue(undefined),
      };
      const result = closeTransportAndWait({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }, transport, {
        processTree: { pid: rootPid, targets: [rootPid] },
        requireRetirement: true,
      });
      if (succeeds) await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toBe(permissionError);
      expect(close).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledWith(rootPid, 'SIGTERM');
      if (deniedAt === 'SIGTERM') expect(kill).not.toHaveBeenCalledWith(rootPid, 'SIGKILL');
      else expect(kill).toHaveBeenCalledWith(rootPid, 'SIGKILL');
    }
  );

  it('does not treat an access-denied liveness probe as proof of exit', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('access denied'), { code: 'EPERM' });
    });
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback(null, JSON.stringify([{ ProcessId: 42001, ParentProcessId: 42000 }]), '');
      return Object.assign(new ChildProcess(), { pid: 1 });
    });
    const { __testHooks } = await import('../src/runtime-process-utils.js');
    await expect(__testHooks.listDescendantPids(42000)).resolves.toEqual([42001]);
  });
});
