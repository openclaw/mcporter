import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CliUsageError } from '../src/cli/errors.js';
import { loadServerDefinitions } from '../src/config.js';

describe('loadServerDefinitions when config is optional', () => {
  let tempHomeDir: string | undefined;
  let homedirSpy: { mockRestore(): void } | undefined;
  let previousEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tempHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-missing-home-'));
    homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(tempHomeDir);
    previousEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    };
    process.env.HOME = tempHomeDir;
    process.env.USERPROFILE = tempHomeDir;
    process.env.APPDATA = path.join(tempHomeDir, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = path.join(tempHomeDir, '.config');
  });

  afterEach(async () => {
    homedirSpy?.mockRestore();
    homedirSpy = undefined;
    process.env.HOME = previousEnv.HOME;
    process.env.USERPROFILE = previousEnv.USERPROFILE;
    process.env.APPDATA = previousEnv.APPDATA;
    process.env.XDG_CONFIG_HOME = previousEnv.XDG_CONFIG_HOME;
    if (tempHomeDir) {
      await fs.rm(tempHomeDir, { recursive: true, force: true }).catch(() => {});
      tempHomeDir = undefined;
    }
  });

  it('returns an empty list when the default config is missing', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-missing-'));
    try {
      const servers = await loadServerDefinitions({ rootDir: tempDir });
      expect(servers).toEqual([]);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('returns an empty list when the config directory exists but the file is missing', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-folder-'));
    try {
      await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
      const servers = await loadServerDefinitions({ rootDir: tempDir });
      expect(servers).toEqual([]);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('returns an empty list and logs when the config file is invalid JSON', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-invalid-'));
    const configDir = path.join(tempDir, 'config');
    await fs.mkdir(configDir, { recursive: true });
    const configPath = path.join(configDir, 'mcporter.json');
    await fs.writeFile(configPath, '{ this is not valid JSON', 'utf8');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const servers = await loadServerDefinitions({ rootDir: tempDir });
      expect(servers).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('Ignoring config');
      expect(warnSpy.mock.calls[0]?.[0]).toContain(configPath);
    } finally {
      warnSpy.mockRestore();
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it.each([
    { name: 'missing', target: 'does-not-exist.json', code: 'ENOENT', problem: 'does not exist' },
    { name: 'a directory', target: 'config-dir', code: 'EISDIR', problem: 'is a directory, not a file' },
    // Windows reports a path below a regular file as ENOENT.
    process.platform === 'win32'
      ? { name: 'under a file', target: 'plain-file/mcporter.json', code: 'ENOENT', problem: 'does not exist' }
      : {
          name: 'under a file',
          target: 'plain-file/mcporter.json',
          code: 'ENOTDIR',
          problem: 'does not exist (a parent path is not a directory)',
        },
  ])(
    'throws a usage error naming the path when an explicit config path is $name',
    async ({ target, code, problem }) => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-explicit-'));
      try {
        await fs.mkdir(path.join(tempDir, 'config-dir'));
        await fs.writeFile(path.join(tempDir, 'plain-file'), '', 'utf8');
        const explicitPath = path.join(tempDir, target);
        const error = await loadServerDefinitions({ configPath: explicitPath }).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(CliUsageError);
        expect(error).toMatchObject({ code });
        expect((error as Error).message).toBe(
          `Config file ${explicitPath} ${problem}. Check the --config path or MCPORTER_CONFIG.`
        );
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  );

  it('loads project config files that contain JSONC comments and trailing commas', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-jsonc-project-'));
    const configDir = path.join(tempDir, 'config');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, 'mcporter.json'),
      `{
        // local MCP servers
        "mcpServers": {
          "demo": {
            "command": "node",
            "args": ["./demo-server.mjs",], // trailing comma
          },
        },
      }`,
      'utf8'
    );

    try {
      const servers = await loadServerDefinitions({ rootDir: tempDir });
      expect(servers).toHaveLength(1);
      expect(servers[0]?.name).toBe('demo');
      expect(servers[0]?.command.kind).toBe('stdio');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('loads explicit config files that start with a UTF-8 BOM', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-bom-explicit-'));
    const explicitPath = path.join(tempDir, 'mcporter.json');
    await fs.writeFile(
      explicitPath,
      '\uFEFF{ "mcpServers": { "demo-http": { "url": "https://example.com/mcp" } } }\r\n',
      'utf8'
    );

    try {
      const servers = await loadServerDefinitions({ configPath: explicitPath });
      expect(servers).toHaveLength(1);
      expect(servers[0]?.name).toBe('demo-http');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('loads explicit .jsonc config files with comments/trailing commas', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-jsonc-explicit-'));
    const explicitPath = path.join(tempDir, 'mcporter.jsonc');
    await fs.writeFile(
      explicitPath,
      `{
        /* explicit JSONC file */
        "mcpServers": {
          "demo-http": {
            "url": "https://example.com/mcp", // allowed comment
          },
        },
      }`,
      'utf8'
    );

    try {
      const servers = await loadServerDefinitions({ configPath: explicitPath });
      expect(servers).toHaveLength(1);
      expect(servers[0]?.name).toBe('demo-http');
      expect(servers[0]?.command.kind).toBe('http');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
