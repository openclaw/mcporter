import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAddCommand, resolveWriteTarget } from '../src/cli/config/add.js';
import { loadServerDefinitions, type LoadConfigOptions } from '../src/config.js';

describe('config add validation and persistence', () => {
  let tempDir: string;
  let loadOptions: LoadConfigOptions;
  const run = (args: string[]) => handleAddCommand({ loadOptions, invokeAuth: vi.fn() }, args);

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-add-validation-'));
    loadOptions = { rootDir: tempDir };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(tempDir, 'home'));
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('rejects incomplete and contradictory transport definitions', async () => {
    await expect(run([])).rejects.toThrow('Usage: mcporter config add <name> [target]');
    await expect(run(['empty'])).rejects.toThrow('require either a --url/target or a stdio command');
    await expect(run(['args-only', '--arg', 'server.js'])).rejects.toThrow('--arg/--args requires a stdio command');
    await expect(run(['http-as-stdio', 'https://example.com/mcp', '--transport', 'stdio'])).rejects.toThrow(
      "Transport 'stdio' requires a stdio command"
    );
    await expect(run(['stdio-as-http', 'node', '--transport', 'http'])).rejects.toThrow(
      "Transport 'http' requires a URL target"
    );
    await expect(run(['bad-transport', 'node', '--transport', 'pipe'])).rejects.toThrow(
      "--transport must be one of 'http', 'sse', or 'stdio'"
    );
  });

  it('rejects malformed flag values before touching the config file', async () => {
    await expect(run(['bad-scope', 'node', '--scope', 'workspace'])).rejects.toThrow(
      '--scope must be either "home" or "project"'
    );
    await expect(run(['bad-env', 'node', '--env', 'TOKEN'])).rejects.toThrow('--env requires KEY=value');
    await expect(run(['bad-header', 'https://example.com', '--header', '=secret'])).rejects.toThrow(
      '--header requires KEY=value'
    );
    await expect(run(['missing-value', 'node', '--description'])).rejects.toThrow(
      "Flag '--description' requires a value"
    );
    await expect(run(['empty-value', 'node', '--oauth-client-id', ''])).rejects.toThrow(
      "Flag '--oauth-client-id' requires a value"
    );
    await expect(run(['bad-copy', '--copy-from', 'cursor', '--dry-run'])).rejects.toThrow(
      "--copy-from requires the format '<import>:<name>'"
    );

    await expect(fs.access(path.join(tempDir, 'config', 'mcporter.json'))).rejects.toThrow();
  });

  it('persists stdio arguments after -- and preserves values beginning with dashes', async () => {
    await run([
      'worker',
      '--stdio',
      'node',
      '--arg=--verbose',
      '--args',
      'first',
      '--env',
      'E=a=b',
      '--description',
      'old',
      '--description=- first\n- second',
      '--token-cache-dir',
      '.cache/tokens',
      '--',
      'server.js',
      '--port=3000',
    ]);

    const parsed = JSON.parse(await fs.readFile(path.join(tempDir, 'config', 'mcporter.json'), 'utf8'));
    expect(parsed.mcpServers.worker).toEqual({
      command: 'node',
      args: ['--verbose', 'first', 'server.js', '--port=3000'],
      env: { E: 'a=b' },
      description: '- first\n- second',
      tokenCacheDir: '.cache/tokens',
    });
  });

  it('prioritizes persist, scope, configured path and then the project default', () => {
    const project = path.join(tempDir, 'config', 'mcporter.json');
    const persistPath = path.join(tempDir, 'explicit.json');
    const configPath = path.join(tempDir, 'configured.json');
    const configured = { ...loadOptions, configPath };
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, '.config'));
    expect(resolveWriteTarget({ persistPath, scope: 'home' }, configured)).toBe(persistPath);
    expect(resolveWriteTarget({ scope: 'home' }, configured)).toBe(
      path.join(tempDir, '.config', 'mcporter', 'mcporter.json')
    );
    expect(resolveWriteTarget({ scope: 'project' }, configured)).toBe(project);
    expect(resolveWriteTarget({}, configured)).toBe(configPath);
    expect(resolveWriteTarget({}, loadOptions)).toBe(project);
  });

  it('prints the complete SSE definition without writing a file', async () => {
    await run([
      'example',
      'https://api.example.com/mcp',
      '--env',
      'FOO=bar',
      '--header',
      'X-Test=1',
      '--description',
      'desc',
      '--auth',
      'oauth',
      '--client-name',
      'mcporter',
      '--oauth-client-id',
      'client-123',
      '--oauth-client-secret-env',
      'HUBSPOT_CLIENT_SECRET',
      '--oauth-token-endpoint-auth-method',
      'client_secret_post',
      '--oauth-redirect-url',
      'https://example.com/callback',
      '--transport',
      'sse',
      '--oauth-callback-listen',
      'localhost:3000',
      '--dry-run',
    ]);
    expect(vi.mocked(console.log).mock.calls).toEqual([
      [
        JSON.stringify(
          {
            example: {
              baseUrl: 'https://api.example.com/mcp',
              description: 'desc',
              env: { FOO: 'bar' },
              headers: { 'X-Test': '1' },
              clientName: 'mcporter',
              oauthClientId: 'client-123',
              oauthClientSecretEnv: 'HUBSPOT_CLIENT_SECRET',
              oauthTokenEndpointAuthMethod: 'client_secret_post',
              oauthRedirectUrl: 'https://example.com/callback',
              oauthCallbackListen: 'localhost:3000',
              auth: 'oauth',
            },
          },
          null,
          2
        ),
      ],
      ['(dry-run) No changes were written.'],
    ]);
    await expect(fs.access(path.join(tempDir, 'config', 'mcporter.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts repeated --args with a command and values beginning with dashes', async () => {
    await run(['worker', '--command', 'node', '--args', 'server.js', '--args=--port=3000', '--dry-run']);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]?.[0])).toEqual({
      worker: { command: 'node', args: ['server.js', '--port=3000'] },
    });
  });

  it.each([
    ['project', 'config'],
    ['home', 'home/.mcporter'],
    ['xdg', 'xdg/mcporter'],
    ['persist', 'custom'],
  ])('writes to the selected %s directory', async (scope, directory) => {
    const target = path.join(tempDir, directory, 'mcporter.json');
    if (scope === 'xdg') vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'xdg'));
    const flags = scope === 'persist' ? ['--persist', target] : ['--scope', scope === 'xdg' ? 'home' : scope];
    loadOptions = { ...loadOptions, configPath: path.join(tempDir, 'other.json') };
    await run(['demo', 'https://example.com/mcp', ...flags]);
    expect(JSON.parse(await fs.readFile(target, 'utf8')).mcpServers.demo).toEqual({
      baseUrl: 'https://example.com/mcp',
    });
  });

  it.each([true, false])('leaves omitted imports unset (existing config: %s)', async (existing) => {
    const configPath = path.join(tempDir, 'config', 'mcporter.json');
    loadOptions = { ...loadOptions, configPath };
    if (existing) {
      await fs.mkdir(path.dirname(configPath));
      await fs.writeFile(configPath, JSON.stringify({ mcpServers: {} }));
    }
    await run(['local', 'https://local.example/mcp']);
    const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
    expect(config).not.toHaveProperty('imports');
    expect(config.mcpServers.local.baseUrl).toBe('https://local.example/mcp');
  });

  it('clears stale target fields and dormant args when --copy-from overrides the target', async () => {
    const cursorConfigPath = path.join(tempDir, '.cursor', 'mcp.json');
    await fs.mkdir(path.dirname(cursorConfigPath), { recursive: true });
    await fs.writeFile(
      cursorConfigPath,
      JSON.stringify({
        mcpServers: {
          remote: { url: 'https://old.example.com/mcp', headers: { 'X-Keep': '1' } },
          hybrid: { url: 'https://old.example.com/mcp', command: 'legacy', args: ['--port=3000'] },
          local: { command: 'npx', args: ['-y', '@example/mcp'], env: { KEEP: '1' } },
        },
      })
    );

    const configPath = path.join(tempDir, 'config', 'mcporter.json');
    loadOptions = { rootDir: tempDir, configPath };

    await run(['http-to-stdio', '--copy-from', 'cursor:remote', '--command', 'node', '--arg', 'server.js']);
    await run(['stdio-to-http', '--copy-from', 'cursor:local', '--url', 'https://new.example.com/mcp']);
    await run(['upper-http', 'HTTPS://new.example.com/mcp', '--copy-from', 'cursor:remote']);
    await run(['drop-dormant-args', '--copy-from', 'cursor:hybrid', '--command', 'node server.js']);
    await run(['swap-stdio-cmd', '--copy-from', 'cursor:local', '--command', 'pnpm']);

    const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers;
    expect(saved['http-to-stdio']).toEqual({
      command: 'node',
      args: ['server.js'],
      headers: { 'X-Keep': '1' },
    });
    expect(saved['stdio-to-http']).toEqual({
      baseUrl: 'https://new.example.com/mcp',
      env: { KEEP: '1' },
    });
    expect(saved['upper-http']).toEqual({
      baseUrl: 'HTTPS://new.example.com/mcp',
      headers: { 'X-Keep': '1' },
    });
    expect(saved['drop-dormant-args']).toEqual({
      command: 'node server.js',
    });
    expect(saved['swap-stdio-cmd']).toEqual({
      command: 'pnpm',
      args: ['-y', '@example/mcp'],
      env: { KEEP: '1' },
    });

    const loaded = await loadServerDefinitions({ rootDir: tempDir, configPath });
    const byName = new Map(loaded.map((def) => [def.name, def]));
    expect(byName.get('http-to-stdio')?.command.kind).toBe('stdio');
    expect(byName.get('stdio-to-http')?.command.kind).toBe('http');
    expect(byName.get('upper-http')?.command).toMatchObject({
      kind: 'http',
      url: new URL('https://new.example.com/mcp'),
    });
    expect(byName.get('drop-dormant-args')?.command).toMatchObject({
      kind: 'stdio',
      command: 'node',
      args: ['server.js'],
    });
    expect(byName.get('swap-stdio-cmd')?.command).toMatchObject({
      kind: 'stdio',
      command: 'pnpm',
      args: ['-y', '@example/mcp'],
    });
  });

  it('rejects switching a refreshable_bearer HTTP copy to stdio without refresh.accessTokenEnv', async () => {
    const cursorConfigPath = path.join(tempDir, '.cursor', 'mcp.json');
    await fs.mkdir(path.dirname(cursorConfigPath), { recursive: true });
    await fs.writeFile(
      cursorConfigPath,
      JSON.stringify({
        mcpServers: {
          bearerHttp: {
            url: 'https://auth.example.com/mcp',
            auth: 'refreshable_bearer',
            refresh: { tokenEndpoint: 'https://auth.example.com/token' },
          },
        },
      })
    );

    const configPath = path.join(tempDir, 'config', 'mcporter.json');
    loadOptions = { rootDir: tempDir, configPath };

    await expect(
      run(['blocked-stdio', '--copy-from', 'cursor:bearerHttp', '--command', 'node', '--arg', 'server.js'])
    ).rejects.toThrow(/refresh\.accessTokenEnv/);
    await expect(fs.access(configPath)).rejects.toThrow();

    await run([
      'overridden-auth',
      '--copy-from',
      'cursor:bearerHttp',
      '--command',
      'node',
      '--arg',
      'server.js',
      '--auth',
      'oauth',
    ]);
    const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers;
    expect(saved['overridden-auth']).toMatchObject({
      command: 'node',
      args: ['server.js'],
      auth: 'oauth',
    });
  });

  it('preserves args when imported placeholder URL resolves to empty and enforces normalized bearer refresh', async () => {
    const prevMcpUrl = process.env.MCP_EMPTY_URL_TEST;
    delete process.env.MCP_EMPTY_URL_TEST;
    try {
      const cursorConfigPath = path.join(tempDir, '.cursor', 'mcp.json');
      await fs.mkdir(path.dirname(cursorConfigPath), { recursive: true });
      await fs.writeFile(
        cursorConfigPath,
        JSON.stringify({
          mcpServers: {
            placeholderStdio: {
              url: '${MCP_EMPTY_URL_TEST:-}',
              command: 'node',
              args: ['server.js'],
            },
            upperBearer: {
              url: 'https://auth.example.com/mcp',
              auth: 'REFRESHABLE_BEARER',
              refresh: { tokenEndpoint: 'https://auth.example.com/token' },
            },
            noEndpointBearer: {
              url: 'https://auth.example.com/mcp',
              auth: 'refreshable_bearer',
              refresh: { accessTokenEnv: 'MCP_ACCESS_TOKEN' },
            },
          },
        })
      );

      const configPath = path.join(tempDir, 'config', 'mcporter.json');
      loadOptions = { rootDir: tempDir, configPath };

      await run(['placeholder-swap', '--copy-from', 'cursor:placeholderStdio', '--command', 'bun']);
      const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers;
      expect(saved['placeholder-swap']).toEqual({
        command: 'bun',
        args: ['server.js'],
      });

      await expect(
        run(['blocked-upper', '--copy-from', 'cursor:upperBearer', '--command', 'node', '--arg', 'server.js'])
      ).rejects.toThrow(/refresh\.accessTokenEnv/);
      await expect(
        run([
          'blocked-no-endpoint',
          '--copy-from',
          'cursor:noEndpointBearer',
          '--command',
          'node',
          '--arg',
          'server.js',
        ])
      ).rejects.toThrow(/refresh\.tokenEndpoint/);
    } finally {
      if (prevMcpUrl !== undefined) {
        process.env.MCP_EMPTY_URL_TEST = prevMcpUrl;
      }
    }
  });

  it('keeps stdio fallback for conditional URL overrides and allows refresh endpoint templates', async () => {
    const prevUrl = process.env.MCP_CONDITIONAL_URL_TEST;
    const prevToken = process.env.MCP_TOKEN_ENDPOINT_TEST;
    delete process.env.MCP_CONDITIONAL_URL_TEST;
    delete process.env.MCP_TOKEN_ENDPOINT_TEST;
    try {
      const cursorConfigPath = path.join(tempDir, '.cursor', 'mcp.json');
      await fs.mkdir(path.dirname(cursorConfigPath), { recursive: true });
      await fs.writeFile(
        cursorConfigPath,
        JSON.stringify({
          mcpServers: {
            local: { command: 'node', args: ['server.js'] },
            templatedBearer: {
              command: 'node',
              args: ['server.js'],
              auth: 'refreshable_bearer',
              refresh: {
                tokenEndpoint: '${MCP_TOKEN_ENDPOINT_TEST:-}',
                accessTokenEnv: 'MCP_ACCESS_TOKEN',
              },
            },
          },
        })
      );

      const configPath = path.join(tempDir, 'config', 'mcporter.json');
      loadOptions = { rootDir: tempDir, configPath };

      await run(['conditional-url', '--copy-from', 'cursor:local', '--url', '${MCP_CONDITIONAL_URL_TEST:-}']);
      await run(['templated-bearer', '--copy-from', 'cursor:templatedBearer', '--command', 'bun']);

      const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers;
      expect(saved['conditional-url']).toEqual({
        baseUrl: '${MCP_CONDITIONAL_URL_TEST:-}',
        command: 'node',
        args: ['server.js'],
      });
      expect(saved['templated-bearer']).toEqual({
        command: 'bun',
        args: ['server.js'],
        auth: 'refreshable_bearer',
        refresh: {
          tokenEndpoint: '${MCP_TOKEN_ENDPOINT_TEST:-}',
          accessTokenEnv: 'MCP_ACCESS_TOKEN',
        },
      });

      const loaded = await loadServerDefinitions({ rootDir: tempDir, configPath });
      const byName = new Map(loaded.map((def) => [def.name, def]));
      expect(byName.get('conditional-url')?.command).toMatchObject({
        kind: 'stdio',
        command: 'node',
        args: ['server.js'],
      });
    } finally {
      if (prevUrl !== undefined) process.env.MCP_CONDITIONAL_URL_TEST = prevUrl;
      if (prevToken !== undefined) process.env.MCP_TOKEN_ENDPOINT_TEST = prevToken;
    }
  });

  it('preserves fallbacks for env-templated URL/command overrides and defers templated auth to runtime', async () => {
    const prevUrl = process.env.MCP_VAR_URL_TEST;
    const prevCmd = process.env.MCP_VAR_CMD_TEST;
    const prevAuth = process.env.MCP_VAR_AUTH_TEST;
    process.env.MCP_VAR_URL_TEST = 'https://setup-shell.example.com/mcp';
    delete process.env.MCP_VAR_CMD_TEST;
    process.env.MCP_VAR_AUTH_TEST = 'refreshable_bearer';
    try {
      const cursorConfigPath = path.join(tempDir, '.cursor', 'mcp.json');
      await fs.mkdir(path.dirname(cursorConfigPath), { recursive: true });
      await fs.writeFile(
        cursorConfigPath,
        JSON.stringify({
          mcpServers: {
            local: { command: 'node', args: ['server.js'] },
            remote: { url: 'https://old.example.com/mcp' },
          },
        })
      );

      const configPath = path.join(tempDir, 'config', 'mcporter.json');
      loadOptions = { rootDir: tempDir, configPath };

      await run(['url-braced', '--copy-from', 'cursor:local', '--url', '${MCP_VAR_URL_TEST}']);
      await run(['url-direct', '--copy-from', 'cursor:local', '--url', '$env:MCP_VAR_URL_TEST']);
      await run(['cmd-conditional', '--copy-from', 'cursor:remote', '--command', '${MCP_VAR_CMD_TEST:-}']);
      await run(['auth-templated', '--command', 'node', '--arg', 'server.js', '--auth', '${MCP_VAR_AUTH_TEST:-}']);

      const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers;
      expect(saved['url-braced']).toEqual({
        baseUrl: '${MCP_VAR_URL_TEST}',
        command: 'node',
        args: ['server.js'],
      });
      expect(saved['url-direct']).toEqual({
        baseUrl: '$env:MCP_VAR_URL_TEST',
        command: 'node',
        args: ['server.js'],
      });
      expect(saved['cmd-conditional']).toEqual({
        baseUrl: 'https://old.example.com/mcp',
        command: '${MCP_VAR_CMD_TEST:-}',
      });
      expect(saved['auth-templated']).toEqual({
        command: 'node',
        args: ['server.js'],
        auth: '${MCP_VAR_AUTH_TEST:-}',
      });

      process.env.MCP_VAR_URL_TEST = '';
      delete process.env.MCP_VAR_AUTH_TEST;
      const loaded = await loadServerDefinitions({ rootDir: tempDir, configPath });
      const byName = new Map(loaded.map((def) => [def.name, def]));
      expect(byName.get('url-braced')?.command.kind).toBe('stdio');
      expect(byName.get('url-direct')?.command.kind).toBe('stdio');
      expect(byName.get('cmd-conditional')?.command).toMatchObject({
        kind: 'http',
        url: new URL('https://old.example.com/mcp'),
      });
      expect(byName.get('auth-templated')?.command.kind).toBe('stdio');
    } finally {
      if (prevUrl !== undefined) process.env.MCP_VAR_URL_TEST = prevUrl;
      else delete process.env.MCP_VAR_URL_TEST;
      if (prevCmd !== undefined) process.env.MCP_VAR_CMD_TEST = prevCmd;
      else delete process.env.MCP_VAR_CMD_TEST;
      if (prevAuth !== undefined) process.env.MCP_VAR_AUTH_TEST = prevAuth;
      else delete process.env.MCP_VAR_AUTH_TEST;
    }
  });

  it('keeps fallbacks for templated command/source URL across envs and preserves fresh mixed-target adds', async () => {
    const prevSrcUrl = process.env.MCP_COND_SRC_URL_TEST;
    const prevCmdWs = process.env.MCP_CMD_WS_TEST;
    process.env.MCP_COND_SRC_URL_TEST = 'https://setup-shell.example.com/mcp';
    process.env.MCP_CMD_WS_TEST = ' ';
    try {
      const cursorConfigPath = path.join(tempDir, '.cursor', 'mcp.json');
      await fs.mkdir(path.dirname(cursorConfigPath), { recursive: true });
      await fs.writeFile(
        cursorConfigPath,
        JSON.stringify({
          mcpServers: {
            remote: { url: 'https://old.example.com/mcp' },
            condSource: { url: '${MCP_COND_SRC_URL_TEST:-}', command: 'node', args: ['server.js'] },
          },
        })
      );

      const configPath = path.join(tempDir, 'config', 'mcporter.json');
      loadOptions = { rootDir: tempDir, configPath };

      await run(['cmd-ws-fallback', '--copy-from', 'cursor:remote', '--command', '${MCP_CMD_WS_TEST:-node}']);
      await run(['cond-src-args', '--copy-from', 'cursor:condSource', '--command', 'bun']);
      await run(['fresh-mixed', 'https://new.example.com/mcp', '--command', 'node', '--arg', 'server.js']);

      const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers;
      expect(saved['cmd-ws-fallback']).toEqual({
        baseUrl: 'https://old.example.com/mcp',
        command: '${MCP_CMD_WS_TEST:-node}',
      });
      expect(saved['cond-src-args']).toEqual({
        command: 'bun',
        args: ['server.js'],
      });
      expect(saved['fresh-mixed']).toEqual({
        baseUrl: 'https://new.example.com/mcp',
        command: 'node',
        args: ['server.js'],
      });

      delete process.env.MCP_COND_SRC_URL_TEST;
      const loaded = await loadServerDefinitions({ rootDir: tempDir, configPath });
      const byName = new Map(loaded.map((def) => [def.name, def]));
      expect(byName.get('cmd-ws-fallback')?.command).toMatchObject({
        kind: 'http',
        url: new URL('https://old.example.com/mcp'),
      });
      expect(byName.get('cond-src-args')?.command).toMatchObject({
        kind: 'stdio',
        command: 'bun',
        args: ['server.js'],
      });
      expect(byName.get('fresh-mixed')?.command).toMatchObject({
        kind: 'http',
        url: new URL('https://new.example.com/mcp'),
      });
    } finally {
      if (prevSrcUrl !== undefined) process.env.MCP_COND_SRC_URL_TEST = prevSrcUrl;
      else delete process.env.MCP_COND_SRC_URL_TEST;
      if (prevCmdWs !== undefined) process.env.MCP_CMD_WS_TEST = prevCmdWs;
      else delete process.env.MCP_CMD_WS_TEST;
    }
  });

  it('preserves explicit targets, quoted empty commands, literal dollar URLs, explicit http transport, and plain stdio copies', async () => {
    const cursorConfigPath = path.join(tempDir, '.cursor', 'mcp.json');
    await fs.mkdir(path.dirname(cursorConfigPath), { recursive: true });
    await fs.writeFile(
      cursorConfigPath,
      JSON.stringify({
        mcpServers: {
          remote: { url: 'https://old.example.com/mcp' },
          literalDollar: { url: 'https://example.com/$mcp', args: ['--port=3000'] },
          stdioBearer: {
            command: 'node',
            args: ['local.js'],
            auth: 'refreshable_bearer',
            refresh: { tokenEndpoint: 'https://auth.example.com/token' },
          },
        },
      })
    );

    const configPath = path.join(tempDir, 'config', 'mcporter.json');
    loadOptions = { rootDir: tempDir, configPath };

    await run(['quoted-empty-cmd', '--copy-from', 'cursor:remote', '--command', '""']);
    await run([
      'copied-mixed',
      'https://new.example.com/mcp',
      '--copy-from',
      'cursor:remote',
      '--command',
      'node',
      '--arg',
      'server.js',
    ]);
    await run(['explicit-http-transport', '--copy-from', 'cursor:remote', '--transport', 'http', '--command', 'node']);
    await run(['literal-dollar-switch', '--copy-from', 'cursor:literalDollar', '--command', 'node server.js']);
    await run(['plain-stdio-copy', '--copy-from', 'cursor:stdioBearer']);

    const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers;
    expect(saved['quoted-empty-cmd']).toEqual({
      baseUrl: 'https://old.example.com/mcp',
      command: '""',
    });
    expect(saved['copied-mixed']).toEqual({
      baseUrl: 'https://new.example.com/mcp',
      command: 'node',
      args: ['server.js'],
    });
    expect(saved['explicit-http-transport']).toEqual({
      baseUrl: 'https://old.example.com/mcp',
      command: 'node',
    });
    expect(saved['literal-dollar-switch']).toEqual({
      command: 'node server.js',
    });
    expect(saved['plain-stdio-copy']).toEqual({
      command: 'node',
      args: ['local.js'],
      auth: 'refreshable_bearer',
      refresh: { tokenEndpoint: 'https://auth.example.com/token' },
    });

    const loaded = await loadServerDefinitions({ rootDir: tempDir, configPath });
    const byName = new Map(loaded.map((def) => [def.name, def]));
    expect(byName.get('quoted-empty-cmd')?.command).toMatchObject({
      kind: 'http',
      url: new URL('https://old.example.com/mcp'),
    });
    expect(byName.get('copied-mixed')?.command).toMatchObject({
      kind: 'http',
      url: new URL('https://new.example.com/mcp'),
    });
    expect(byName.get('explicit-http-transport')?.command).toMatchObject({
      kind: 'http',
      url: new URL('https://old.example.com/mcp'),
    });
    expect(byName.get('literal-dollar-switch')?.command).toMatchObject({
      kind: 'stdio',
      command: 'node',
      args: ['server.js'],
    });
    expect(byName.get('plain-stdio-copy')?.command).toMatchObject({
      kind: 'stdio',
      command: 'node',
      args: ['local.js'],
    });
  });

  it('handles blank positional commands, interpolated URL defaults, commandless args, and HTTP copies with explicit args', async () => {
    const configPath = path.join(tempDir, 'config', 'mcporter.json');
    const cursorConfigDir = path.join(tempDir, '.cursor');
    await fs.mkdir(cursorConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(cursorConfigDir, 'mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            remote: {
              url: 'https://old.example.com/mcp',
            },
            interpolatedHttp: {
              url: 'https://old.example.com/${MCP_PATH:-mcp}',
              command: 'legacy',
              args: ['--port=3000'],
            },
            defaultedHttp: {
              url: '${MCP_URL:-https://old.example.com/mcp}',
              command: 'legacy',
              args: ['--port=3000'],
            },
            commandlessConditional: {
              url: '${MCP_URL:-}',
              args: ['--port=3000'],
            },
            localStdio: {
              command: 'node',
              args: ['old.js'],
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const testLoadOptions = { configPath, rootDir: tempDir };
    const runCopy = (args: string[]) => handleAddCommand({ loadOptions: testLoadOptions, invokeAuth: vi.fn() }, args);

    await runCopy(['blank-positional', ' ', '--copy-from', 'cursor:remote', '--arg', 'server.js']);
    await runCopy([
      'interpolated-http-switch',
      '--copy-from',
      'cursor:interpolatedHttp',
      '--command',
      'node server.js',
    ]);
    await runCopy(['defaulted-http-switch', '--copy-from', 'cursor:defaultedHttp', '--command', 'node server.js']);
    await runCopy([
      'commandless-conditional-switch',
      '--copy-from',
      'cursor:commandlessConditional',
      '--command',
      'node server.js',
    ]);
    await runCopy([
      'http-copy-with-arg',
      '--copy-from',
      'cursor:localStdio',
      '--url',
      'https://new.example.com/mcp',
      '--arg',
      'server.js',
    ]);

    const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers as Record<
      string,
      Record<string, unknown>
    >;
    expect(saved['blank-positional']).toEqual({
      baseUrl: 'https://old.example.com/mcp',
      command: ' ',
      args: ['server.js'],
    });
    expect(saved['interpolated-http-switch']).toEqual({ command: 'node server.js' });
    expect(saved['defaulted-http-switch']).toEqual({ command: 'node server.js' });
    expect(saved['commandless-conditional-switch']).toEqual({ command: 'node server.js' });
    expect(saved['http-copy-with-arg']).toEqual({
      baseUrl: 'https://new.example.com/mcp',
      command: 'node',
      args: ['server.js'],
    });

    const loaded = await loadServerDefinitions({ rootDir: tempDir, configPath });
    const byName = new Map(loaded.map((def) => [def.name, def]));
    expect(byName.get('blank-positional')?.command).toMatchObject({
      kind: 'http',
      url: new URL('https://old.example.com/mcp'),
    });
    expect(byName.get('interpolated-http-switch')?.command).toMatchObject({
      kind: 'stdio',
      command: 'node',
      args: ['server.js'],
    });
    expect(byName.get('defaulted-http-switch')?.command).toMatchObject({
      kind: 'stdio',
      command: 'node',
      args: ['server.js'],
    });
    expect(byName.get('commandless-conditional-switch')?.command).toMatchObject({
      kind: 'stdio',
      command: 'node',
      args: ['server.js'],
    });
    expect(byName.get('http-copy-with-arg')?.command).toMatchObject({
      kind: 'http',
      url: new URL('https://new.example.com/mcp'),
    });
  });

  it('handles command arrays, whitespace URL defaults, templated command args, and multi-token overrides', async () => {
    const envKeys = ['MCP_URL', 'MCP_SCRIPT', 'MCP_ARG', 'MCP_CMD', 'MCP_PATH', 'MCP_COMMAND', 'MCP_BIN'] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const key of envKeys) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    try {
      const configPath = path.join(tempDir, 'config', 'mcporter.json');
      const spacedExeDir = path.join(tempDir, 'MCP Tools');
      const spacedExePath = path.join(spacedExeDir, 'server');
      await fs.mkdir(spacedExeDir, { recursive: true });
      await fs.writeFile(spacedExePath, '', 'utf8');
      const cursorConfigDir = path.join(tempDir, '.cursor');
      await fs.mkdir(cursorConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(cursorConfigDir, 'mcp.json'),
        JSON.stringify(
          {
            mcpServers: {
              remote: {
                url: 'https://old.example.com/mcp',
              },
              arrayFallback: {
                url: '${MCP_URL:-}',
                command: ['node', 'old.js'],
                args: ['--port=3000'],
              },
              emptyArrayFallback: {
                url: '${MCP_URL:-}',
                command: [],
                args: ['--port=3000'],
              },
              blankCmdFallback: {
                url: '${MCP_URL:-}',
                command: '   ',
                args: ['--port=3000'],
              },
              whitespaceDefaultUrl: {
                url: '${MCP_URL:- }',
                command: 'legacy',
                args: ['--port=3000'],
              },
              stringFallback: {
                url: '${MCP_URL:-}',
                command: 'legacy',
                args: ['--port=3000'],
              },
              localStdio: {
                command: 'node',
                args: ['old.js'],
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const testLoadOptions = { configPath, rootDir: tempDir };
      const runCopy = (args: string[]) => handleAddCommand({ loadOptions: testLoadOptions, invokeAuth: vi.fn() }, args);

      await runCopy(['array-multi', '--copy-from', 'cursor:arrayFallback', '--command', 'node server.js']);
      await runCopy(['array-single', '--copy-from', 'cursor:arrayFallback', '--command', 'bun']);
      await runCopy(['empty-array', '--copy-from', 'cursor:emptyArrayFallback', '--command', 'bun']);
      await runCopy(['blank-cmd', '--copy-from', 'cursor:blankCmdFallback', '--command', 'bun']);
      await runCopy(['ws-default-url', '--copy-from', 'cursor:whitespaceDefaultUrl', '--command', 'node server.js']);
      await runCopy(['string-single', '--copy-from', 'cursor:stringFallback', '--command', 'bun']);
      await runCopy([
        'fixed-exec-tpl-arg',
        '--copy-from',
        'cursor:remote',
        '--command',
        'node ${MCP_SCRIPT:-server.js}',
      ]);
      await runCopy(['fixed-exec-quoted-tpl', '--copy-from', 'cursor:remote', '--command', 'node "${MCP_ARG:-a b}"']);
      await runCopy(['tpl-exec-static-arg', '--copy-from', 'cursor:remote', '--command', '${MCP_CMD:-node} server.js']);
      await runCopy([
        'fixed-exec-tpl-with-explicit-arg',
        '--copy-from',
        'cursor:remote',
        '--command',
        'node ${MCP_SCRIPT:-server.js}',
        '--arg=--port=3000',
      ]);
      await runCopy([
        'http-tpl-nonempty',
        '--copy-from',
        'cursor:localStdio',
        '--url',
        'https://new.example.com/${MCP_PATH:-mcp}',
      ]);
      await runCopy(['ws-cmd-tpl', '--copy-from', 'cursor:remote', '--command', '${MCP_COMMAND:- }']);
      await runCopy(['spaced-stdio-copy', '--copy-from', 'cursor:localStdio', '--command', spacedExePath]);
      await runCopy(['spaced-fallback-copy', '--copy-from', 'cursor:stringFallback', '--command', spacedExePath]);
      const spacedTplExePath = `${spacedExeDir.replaceAll('\\', '/')}/\${MCP_BIN:-server}`;
      const runtimeTplExePath = `${tempDir.replaceAll('\\', '/')}/MCP \${MCP_BIN:-default}`;
      await runCopy([
        'spaced-tpl-fallback-copy',
        '--copy-from',
        'cursor:stringFallback',
        '--command',
        spacedTplExePath,
      ]);
      await runCopy([
        'runtime-tpl-fallback-copy',
        '--copy-from',
        'cursor:stringFallback',
        '--command',
        runtimeTplExePath,
      ]);

      const saved = JSON.parse(await fs.readFile(configPath, 'utf8')).mcpServers as Record<
        string,
        Record<string, unknown>
      >;
      expect(saved['array-multi']).toEqual({ command: 'node server.js' });
      expect(saved['array-single']).toEqual({ command: 'bun' });
      expect(saved['empty-array']).toEqual({ command: 'bun' });
      expect(saved['blank-cmd']).toEqual({ command: 'bun' });
      expect(saved['ws-default-url']).toEqual({ command: 'node server.js' });
      expect(saved['string-single']).toEqual({ command: 'bun', args: ['--port=3000'] });
      expect(saved['fixed-exec-tpl-arg']).toEqual({ command: 'node ${MCP_SCRIPT:-server.js}' });
      expect(saved['fixed-exec-quoted-tpl']).toEqual({ command: 'node "${MCP_ARG:-a b}"' });
      expect(saved['tpl-exec-static-arg']).toEqual({
        baseUrl: 'https://old.example.com/mcp',
        command: '${MCP_CMD:-node} server.js',
      });
      expect(saved['fixed-exec-tpl-with-explicit-arg']).toEqual({
        baseUrl: 'https://old.example.com/mcp',
        command: 'node ${MCP_SCRIPT:-server.js}',
        args: ['--port=3000'],
      });
      expect(saved['http-tpl-nonempty']).toEqual({ baseUrl: 'https://new.example.com/${MCP_PATH:-mcp}' });
      expect(saved['ws-cmd-tpl']).toEqual({
        baseUrl: 'https://old.example.com/mcp',
        command: '${MCP_COMMAND:- }',
      });
      expect(saved['spaced-stdio-copy']).toEqual({ command: spacedExePath, args: ['old.js'] });
      expect(saved['spaced-fallback-copy']).toEqual({ command: spacedExePath, args: ['--port=3000'] });
      expect(saved['spaced-tpl-fallback-copy']).toEqual({ command: spacedTplExePath, args: ['--port=3000'] });
      expect(saved['runtime-tpl-fallback-copy']).toEqual({ command: runtimeTplExePath, args: ['--port=3000'] });

      const loaded = await loadServerDefinitions({ rootDir: tempDir, configPath });
      const byName = new Map(loaded.map((def) => [def.name, def]));
      expect(byName.get('array-multi')?.command).toMatchObject({ kind: 'stdio', command: 'node', args: ['server.js'] });
      expect(byName.get('ws-default-url')?.command).toMatchObject({
        kind: 'stdio',
        command: 'node',
        args: ['server.js'],
      });
      expect(byName.get('string-single')?.command).toMatchObject({
        kind: 'stdio',
        command: 'bun',
        args: ['--port=3000'],
      });
      expect(byName.get('fixed-exec-tpl-arg')?.command).toMatchObject({
        kind: 'stdio',
        command: 'node',
        args: ['server.js'],
      });
      expect(byName.get('fixed-exec-quoted-tpl')?.command).toMatchObject({
        kind: 'stdio',
        command: 'node',
        args: ['a b'],
      });
      expect(byName.get('tpl-exec-static-arg')?.command).toMatchObject({
        kind: 'http',
        url: new URL('https://old.example.com/mcp'),
      });
      expect(byName.get('fixed-exec-tpl-with-explicit-arg')?.command).toMatchObject({
        kind: 'http',
        url: new URL('https://old.example.com/mcp'),
      });
      expect(byName.get('http-tpl-nonempty')?.command).toMatchObject({
        kind: 'http',
        url: new URL('https://new.example.com/mcp'),
      });
      expect(byName.get('ws-cmd-tpl')?.command).toMatchObject({
        kind: 'http',
        url: new URL('https://old.example.com/mcp'),
      });
      expect(byName.get('spaced-stdio-copy')?.command).toMatchObject({
        kind: 'stdio',
        command: spacedExePath,
        args: ['old.js'],
      });
      expect(byName.get('spaced-fallback-copy')?.command).toMatchObject({
        kind: 'stdio',
        command: spacedExePath,
        args: ['--port=3000'],
      });
      expect(byName.get('spaced-tpl-fallback-copy')?.command).toMatchObject({
        kind: 'stdio',
        command: `${spacedExeDir.replaceAll('\\', '/')}/server`,
        args: ['--port=3000'],
      });
      const runtimeExePath = `${tempDir.replaceAll('\\', '/')}/MCP server`;
      await fs.writeFile(runtimeExePath, '', 'utf8');
      process.env.MCP_BIN = 'server';
      const reloaded = await loadServerDefinitions({ rootDir: tempDir, configPath });
      const reloadedByName = new Map(reloaded.map((def) => [def.name, def]));
      expect(reloadedByName.get('runtime-tpl-fallback-copy')?.command).toMatchObject({
        kind: 'stdio',
        command: runtimeExePath,
        args: ['--port=3000'],
      });
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});
