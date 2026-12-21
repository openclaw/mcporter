import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfigSnapshot, loadServerDefinitions, type RawConfig } from '../src/config.js';

async function writeConfig(dir: string, mcpServers: RawConfig['mcpServers'], settings: Partial<RawConfig> = {}) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'mcporter.json');
  await fs.writeFile(file, JSON.stringify({ imports: [], mcpServers, ...settings }));
  return file;
}

describe('loadServerDefinitions with layered configs', () => {
  let home: string;
  let rootDir: string;
  let homeConfig: string;
  let projectConfig: string;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-layered-'));
    rootDir = path.join(home, 'project');
    homeConfig = path.join(home, '.config', 'mcporter');
    projectConfig = path.join(rootDir, 'config');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('APPDATA', path.join(home, 'AppData', 'Roaming'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
    vi.stubEnv('MCPORTER_CONFIG', undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  it('merges home then project entries and retains the overridden source', async () => {
    const first = await writeConfig(
      homeConfig,
      {
        fromHome: { baseUrl: 'https://home.example.com/mcp' },
        overrideMe: { baseUrl: 'https://home-override.example.com/mcp' },
      },
      { daemonIdleTimeoutMs: 8000, oauthVaultEncryption: 'required' }
    );
    const second = await writeConfig(
      projectConfig,
      {
        fromProject: { baseUrl: 'https://project.example.com/mcp' },
        overrideMe: { baseUrl: 'https://project-override.example.com/mcp' },
      },
      { daemon_idle_timeout_ms: 3000 }
    );
    const { servers, daemon, vaultEncryption } = await loadConfigSnapshot({ rootDir });
    expect(
      servers.map(({ name, command, oauthVaultEncryption }) => [
        name,
        command.kind === 'http' && command.url.href,
        oauthVaultEncryption,
      ])
    ).toEqual([
      ['fromHome', 'https://home.example.com/mcp', 'required'],
      ['overrideMe', 'https://project-override.example.com/mcp', 'required'],
      ['fromProject', 'https://project.example.com/mcp', 'required'],
    ]);
    expect(servers[1]?.sources?.map((source) => source.path)).toEqual([second, first]);
    expect(daemon.idleTimeoutMs).toBe(3000);
    expect(vaultEncryption).toBe('required');
  });

  it('does not resolve environment placeholders for shadowed home entries', async () => {
    vi.stubEnv('MCPORTER_LAYER_MISSING', undefined);
    await writeConfig(homeConfig, { demo: { baseUrl: '${MCPORTER_LAYER_MISSING}' } });
    await writeConfig(projectConfig, { demo: { command: 'demo' } });
    await expect(loadServerDefinitions({ rootDir })).resolves.toMatchObject([
      { name: 'demo', command: { kind: 'stdio', command: 'demo' } },
    ]);
  });

  it('falls back to home config when project config is missing', async () => {
    await writeConfig(homeConfig, { fromHome: { baseUrl: 'https://home.example.com/mcp' } });
    await expect(loadServerDefinitions({ rootDir })).resolves.toMatchObject([{ name: 'fromHome' }]);
  });

  it('falls back to the legacy home file for an empty XDG_CONFIG_HOME', async () => {
    vi.stubEnv('XDG_CONFIG_HOME', path.join(home, 'embedder-private-xdg'));
    await writeConfig(path.join(home, '.mcporter'), { qmd: { command: 'node', args: ['qmd-server.js'] } });
    await expect(loadServerDefinitions({ rootDir })).resolves.toMatchObject([{ name: 'qmd' }]);
  });

  it('uses an explicit config path without merging', async () => {
    await writeConfig(homeConfig, { fromHome: { baseUrl: 'https://home.example.com/mcp' } });
    const configPath = await writeConfig(projectConfig, {
      onlyProject: { baseUrl: 'https://project.example.com/mcp' },
    });
    await expect(loadServerDefinitions({ rootDir, configPath })).resolves.toMatchObject([{ name: 'onlyProject' }]);
  });
});
