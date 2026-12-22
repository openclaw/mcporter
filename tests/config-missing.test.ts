import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CliUsageError } from '../src/cli/errors.js';
import { loadServerDefinitions } from '../src/config.js';

describe('loadServerDefinitions when config is optional', () => {
  let tempHomeDir: string;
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
    await fs.rm(tempHomeDir, { recursive: true, force: true });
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
      await fs.mkdir(path.join(tempHomeDir, 'config-dir'));
      await fs.writeFile(path.join(tempHomeDir, 'plain-file'), '');
      const configPath = path.join(tempHomeDir, target);
      const servers = loadServerDefinitions({ configPath });
      await expect(servers).rejects.toBeInstanceOf(CliUsageError);
      await expect(servers).rejects.toMatchObject({
        code,
        path: configPath,
        cause: expect.objectContaining({ code }),
        message: `Config file ${configPath} ${problem}. Check the --config path or MCPORTER_CONFIG.`,
      });
    }
  );

  it.each([
    {
      name: 'truncated JSON',
      content: '{ "mcpServers": {',
      problem: 'is not valid JSON: Failed to parse JSON (offset 17): CloseBraceExpected',
    },
    {
      name: 'mcpServers as an array',
      content: '{ "mcpServers": [] }',
      problem: 'is not a valid mcporter config: mcpServers: Invalid input: expected record, received array',
    },
    {
      name: 'a numeric server command',
      content: '{ "mcpServers": { "demo": { "command": 5 } } }',
      problem:
        'is not a valid mcporter config: mcpServers.demo.command: Invalid input (expected string, received number | expected array, received number)',
    },
  ])('throws a usage error naming the path when an explicit config has $name', async ({ content, problem }) => {
    const configPath = path.join(tempHomeDir, 'bad.json');
    await fs.writeFile(configPath, content, 'utf8');
    const servers = loadServerDefinitions({ configPath });
    await expect(servers).rejects.toBeInstanceOf(CliUsageError);
    await expect(servers).rejects.toMatchObject({
      path: configPath,
      cause: expect.any(Error),
      message: `Config file ${configPath} ${problem}.`,
    });
  });

  it('escapes controls in schema paths without changing the original error', async () => {
    const configPath = path.join(tempHomeDir, 'bad.json');
    const name = 'demo\nnext\u001b\u0085\u2028';
    await fs.writeFile(configPath, JSON.stringify({ mcpServers: { [name]: { command: 5 } } }));
    await expect(loadServerDefinitions({ configPath })).rejects.toMatchObject({
      message: expect.stringContaining('mcpServers.demo\\u000anext\\u001b\\u0085\\u2028.command'),
      cause: expect.objectContaining({
        issues: [expect.objectContaining({ path: ['mcpServers', name, 'command'] })],
      }),
    });
  });

  it('does not mistake a server named ENOENT for a missing config file', async () => {
    const configPath = path.join(tempHomeDir, 'config', 'mcporter.json');
    await fs.mkdir(path.dirname(configPath));
    await fs.writeFile(configPath, '{"mcpServers":{"ENOENT":{"command":5}}}');
    await expect(loadServerDefinitions({ rootDir: tempHomeDir })).rejects.toMatchObject({
      path: configPath,
      message: expect.stringContaining('mcpServers.ENOENT.command'),
    });
  });

  it('names the path when a discovered project config has the wrong shape', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-config-shape-'));
    const configPath = path.join(tempDir, 'config', 'mcporter.json');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, '{ "mcpServers": [] }', 'utf8');
    try {
      const servers = loadServerDefinitions({ rootDir: tempDir });
      await expect(servers).rejects.toBeInstanceOf(CliUsageError);
      await expect(servers).rejects.toMatchObject({
        path: configPath,
        message: `Config file ${configPath} is not a valid mcporter config: mcpServers: Invalid input: expected record, received array.`,
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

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
