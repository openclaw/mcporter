import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPORTER_VERSION } from '../src/runtime.js';

process.env.MCPORTER_DISABLE_AUTORUN = '1';
const cliModulePromise = import('../src/cli.js');
const originalCwd = process.cwd();
const originalExitCode = process.exitCode;

describe('CLI config fallback', () => {
  let home: string;
  let logs: string[];
  let warnings: string[];

  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-cli-empty-')));
    process.chdir(home);
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('APPDATA', path.join(home, 'AppData', 'Roaming'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
    vi.stubEnv('MCPORTER_CONFIG', undefined);
    vi.stubEnv('MCPORTER_NO_FORCE_EXIT', '1');
    logs = [];
    warnings = [];
    vi.spyOn(console, 'log').mockImplementation((message: string) => {
      logs.push(message);
    });
    vi.spyOn(console, 'warn').mockImplementation((message: string) => {
      warnings.push(message);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = originalExitCode;
    await fs.rm(home, { recursive: true, force: true });
  });

  it.each(['list', 'doctor'])('runs config %s without a registry', async (command) => {
    const { runCli } = await cliModulePromise;
    await runCli(['config', command]);
    expect(warnings).toEqual([]);
    if (command === 'doctor') expect(logs[0]).toBe(`MCPorter ${MCPORTER_VERSION}`);
  });

  it.each(['list', 'doctor'])('warns once on corrupt default config during config %s', async (command) => {
    const { runCli } = await cliModulePromise;
    const configPath = path.join(home, 'config', 'mcporter.json');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, '{ invalid : json');
    await runCli(['config', command]);
    expect(warnings).toEqual([expect.stringContaining(configPath)]);
    expect(warnings[0]).toContain('Ignoring config');
    if (command === 'doctor') expect(logs[0]).toBe(`MCPorter ${MCPORTER_VERSION}`);
  });

  it('reports an empty server list in both text and JSON', async () => {
    const { runCli } = await cliModulePromise;
    await runCli(['list']);
    expect(logs.join('\n')).toContain('No MCP servers configured');
    logs.length = 0;
    await runCli(['list', '--json']);
    expect(JSON.parse(logs.at(-1) ?? '{}')).toMatchObject({ servers: [] });
    expect(warnings).toEqual([]);
  });

  it('starts the isolated daemon without configuration or keep-alive definitions', async () => {
    const { runCli } = await cliModulePromise;
    // A detached daemon inherits cwd and can keep it locked on Windows after acknowledging stop.
    process.chdir(originalCwd);
    try {
      await runCli(['--root', home, 'daemon', 'start']);
      expect(warnings).toEqual([]);
      expect(logs.join('\n')).toContain('Single-user daemon started.');
    } finally {
      await runCli(['--root', home, 'daemon', 'stop']);
    }
  });
});
