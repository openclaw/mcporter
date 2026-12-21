import { afterEach, describe, expect, it, vi } from 'vitest';

process.env.MCPORTER_DISABLE_AUTORUN = '1';
const cliModulePromise = import('../src/cli.js');

describe('mcporter auth help shortcut', () => {
  const originalExitCode = process.exitCode;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = originalExitCode;
  });

  it.each(['--help', 'help'])('prints auth-specific help for %s', async (token) => {
    vi.stubEnv('MCPORTER_NO_FORCE_EXIT', '1');
    const { runCli } = await cliModulePromise;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCli(['auth', token]);

    const output = errorSpy.mock.calls.map(([message]) => String(message)).join('\n');
    expect(output).toContain('Usage: mcporter auth');
    expect(output).toContain('--no-browser');
    expect(output).toContain('--browser none');
    expect(output).toContain('MCPORTER_OAUTH_NO_BROWSER');
    expect(process.exitCode).toBe(0);
  });
});
