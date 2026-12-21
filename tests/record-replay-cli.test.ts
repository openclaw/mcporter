import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { handleRecordReplayCli } from '../src/cli/record-replay-command.js';

const spawnMock = vi.hoisted(() => {
  const calls: Array<{ command: string; args: string[]; options: { env?: NodeJS.ProcessEnv } }> = [];
  let exitCode: number | null = 0;
  let exitSignal: NodeJS.Signals | null = null;
  const spawn = vi.fn((command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ command, args, options });
    const child = {
      once(event: string, handler: (codeOrError: number | Error | null, signal?: NodeJS.Signals | null) => void) {
        if (event === 'exit') {
          queueMicrotask(() => handler(exitCode, exitSignal));
        }
        return child;
      },
    };
    return child;
  });
  return {
    calls,
    spawn,
    setExit(code: number | null, signal: NodeJS.Signals | null = null) {
      exitCode = code;
      exitSignal = signal;
    },
  };
});

vi.mock('node:child_process', () => ({
  spawn: spawnMock.spawn,
}));

const originalExitCode = process.exitCode;

describe('record/replay CLI command environments', () => {
  beforeEach(() => {
    spawnMock.calls.length = 0;
    spawnMock.spawn.mockClear();
    spawnMock.setExit(0);
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = originalExitCode;
  });

  describe.each([
    ['record', 'MCPORTER_RECORD', 'MCPORTER_REPLAY'],
    ['replay', 'MCPORTER_REPLAY', 'MCPORTER_RECORD'],
  ] as const)('%s', (mode, key, other) => {
    const expectedEnv = { [key]: 'demo', [`${key}_SERVER`]: 'github', MCPORTER_DISABLE_KEEPALIVE: '*' };

    it('clears the other mode and disables keep-alive for child commands', async () => {
      vi.stubEnv(other, 'stale');
      vi.stubEnv(`${other}_SERVER`, 'linear');
      await handleRecordReplayCli(mode, ['demo', '--server', 'github', '--', 'node', 'script.js']);
      expect(spawnMock.calls).toHaveLength(1);
      const env = spawnMock.calls[0]?.options.env;
      expect(env).toMatchObject(expectedEnv);
      expect(env).not.toHaveProperty(other);
      expect(env).not.toHaveProperty(`${other}_SERVER`);
    });

    it('drops an inherited server filter when starting an unfiltered session', async () => {
      vi.stubEnv(`${key}_SERVER`, 'stale');
      await handleRecordReplayCli(mode, ['demo', '--', 'node', '--help']);
      const child = spawnMock.calls[0];
      expect(child?.args).toEqual(['--help']);
      expect(child?.options.env).not.toHaveProperty(`${key}_SERVER`);
      expect(process.env[`${key}_SERVER`]).toBe('stale');
    });

    it('writes private config and matching manual instructions', async ({ onTestFinished }) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-session-'));
      onTestFinished(() => fs.rm(home, { recursive: true, force: true }));
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handleRecordReplayCli(mode, ['demo', '--server', 'github']);
      const dir = path.join(home, '.mcporter', 'recordings');
      const configPath = path.join(dir, 'demo.config.json');
      expect(JSON.parse(await fs.readFile(configPath, 'utf8'))).toEqual({
        session: 'demo',
        server: 'github',
        mode,
        [`${mode}Path`]: path.join(dir, 'demo.ndjson'),
        env: expectedEnv,
      });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(`Set ${key}=demo and ${key}_SERVER=github and MCPORTER_DISABLE_KEEPALIVE=*`)
      );
      await expectPrivateRecordingPermissions(configPath);
    });
  });

  it('propagates nonzero child exit codes', async () => {
    spawnMock.setExit(7);

    await handleRecordReplayCli('record', ['demo', '--', 'node', 'script.js']);

    expect(process.exitCode).toBe(7);
  });

  it('rejects child signal termination with the existing command error', async () => {
    spawnMock.setExit(null, 'SIGTERM');

    await expect(handleRecordReplayCli('replay', ['demo', '--', 'node', 'script.js'])).rejects.toThrow(
      "Command 'node' exited from signal SIGTERM."
    );
  });
});

async function expectPrivateRecordingPermissions(filePath: string): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  expect((await fs.stat(path.dirname(filePath))).mode & 0o777).toBe(0o700);
  expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
}
