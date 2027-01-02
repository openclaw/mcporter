import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfigSnapshot, loadServerDefinitions } from '../src/config.js';
import { materializeHeaders } from '../src/runtime-header-utils.js';

const TEMP_DIR = path.join(os.tmpdir(), 'mcporter-config-test');

describe('config normalization', () => {
  it('injects Accept header for HTTP servers', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter.json');
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          mcpServers: {
            test: {
              baseUrl: 'https://example.com/mcp',
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    const server = servers.find((entry) => entry.name === 'test');
    expect(server).toBeDefined();
    expect(server?.command.kind).toBe('http');
    const headers = server?.command.kind === 'http' ? server.command.headers : undefined;
    expect(headers).toBeDefined();
    expect(headers?.accept?.toLowerCase()).toContain('application/json');
    expect(headers?.accept?.toLowerCase()).toContain('text/event-stream');
  });

  it('respects cwd on stdio servers', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter-cwd.json');
    const absoluteCwd = path.join(os.tmpdir(), 'mcporter-cwd-absolute');
    await fs.mkdir(absoluteCwd, { recursive: true });
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          mcpServers: {
            absolute: {
              command: 'node',
              args: ['server.js'],
              cwd: absoluteCwd,
            },
            relative: {
              command: 'node',
              args: ['server.js'],
              cwd: 'packages/foo',
            },
            tilde: {
              command: 'node',
              args: ['server.js'],
              cwd: '~/mcporter-cwd-home',
            },
            tildeBackslash: {
              command: 'node',
              args: ['server.js'],
              cwd: '~\\mcporter-cwd-home',
            },
            defaulted: {
              command: 'node',
              args: ['server.js'],
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    const byName = new Map(servers.map((entry) => [entry.name, entry]));
    const cwdFor = (name: string): string | undefined => {
      const command = byName.get(name)?.command;
      return command?.kind === 'stdio' ? command.cwd : undefined;
    };

    expect(cwdFor('absolute')).toBe(absoluteCwd);
    expect(cwdFor('relative')).toBe(path.resolve(TEMP_DIR, 'packages/foo'));
    expect(cwdFor('tilde')).toBe(path.join(os.homedir(), 'mcporter-cwd-home'));
    expect(cwdFor('tildeBackslash')).toBe(path.join(os.homedir(), 'mcporter-cwd-home'));
    expect(cwdFor('defaulted')).toBe(TEMP_DIR);
  });

  it('normalizes oauthScope from camelCase and snake_case keys', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter-oauth-scope.json');
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          mcpServers: {
            camel: {
              baseUrl: 'https://example.com/mcp',
              auth: 'oauth',
              oauthScope: 'openid profile',
            },
            snake: {
              baseUrl: 'https://example.com/mcp',
              auth: 'oauth',
              oauth_scope: 'email',
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    const camel = servers.find((entry) => entry.name === 'camel');
    const snake = servers.find((entry) => entry.name === 'snake');
    expect(camel?.oauthScope).toBe('openid profile');
    expect(snake?.oauthScope).toBe('email');
  });

  it('normalizes OAuth client metadata URLs from camelCase and snake_case keys', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter-oauth-client-metadata.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          camel: {
            baseUrl: 'https://example.com/mcp',
            oauthClientMetadataUrl: 'https://client.example.com/camel.json',
          },
          snake: {
            baseUrl: 'https://example.com/mcp',
            oauth_client_metadata_url: 'https://client.example.com/snake.json',
          },
        },
      }),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    expect(servers.find((entry) => entry.name === 'camel')?.oauthClientMetadataUrl).toBe(
      'https://client.example.com/camel.json'
    );
    expect(servers.find((entry) => entry.name === 'snake')?.oauthClientMetadataUrl).toBe(
      'https://client.example.com/snake.json'
    );
  });

  it('normalizes HTTP fetch compatibility options', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter-http-fetch.json');
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          mcpServers: {
            camel: {
              baseUrl: 'https://api.sunsama.com/mcp',
              httpFetch: 'node-http1',
            },
            snake: {
              baseUrl: 'https://example.com/mcp',
              http_fetch: 'node-http1',
            },
            defaulted: {
              baseUrl: 'https://example.com/mcp',
              httpFetch: 'default',
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    expect(servers.find((entry) => entry.name === 'camel')?.httpFetch).toBe('node-http1');
    expect(servers.find((entry) => entry.name === 'snake')?.httpFetch).toBe('node-http1');
    expect(servers.find((entry) => entry.name === 'defaulted')?.httpFetch).toBe('default');
  });

  it('normalizes protocolVersion from camelCase and snake_case keys', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter-protocol-version.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          automatic: { baseUrl: 'https://example.com/auto', protocolVersion: 'auto' },
          legacy: { baseUrl: 'https://example.com/legacy', protocol_version: 'legacy' },
          modern: { command: 'node', args: ['server.js'], protocolVersion: '2026-07-28' },
        },
      }),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    expect(servers.find((entry) => entry.name === 'automatic')?.protocolVersion).toBe('auto');
    expect(servers.find((entry) => entry.name === 'legacy')?.protocolVersion).toBe('legacy');
    expect(servers.find((entry) => entry.name === 'modern')?.protocolVersion).toBe('2026-07-28');
  });

  it('normalizes Chrome relay policy from camelCase and snake_case keys', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter-chrome-relay.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          strict: { command: 'npx', args: ['chrome-devtools-mcp', '--autoConnect'], chromeDevtoolsRelay: 'require' },
          disabled: { command: 'npx', args: ['chrome-devtools-mcp', '--autoConnect'], chrome_devtools_relay: 'off' },
        },
      }),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    expect(servers.find((entry) => entry.name === 'strict')?.chromeDevtoolsRelay).toBe('require');
    expect(servers.find((entry) => entry.name === 'disabled')?.chromeDevtoolsRelay).toBe('off');
  });

  it('loads daemon idle timeout from config layers', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-daemon-idle-'));
    const configDir = path.join(rootDir, 'config');
    const configPath = path.join(configDir, 'mcporter.json');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          daemonIdleTimeoutMs: 12_345,
          mcpServers: {},
        },
        null,
        2
      ),
      'utf8'
    );

    expect((await loadConfigSnapshot({ rootDir })).daemon).toEqual({ idleTimeoutMs: 12_345 });
  });

  it('normalizes refreshable bearer config for stdio servers', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter-refreshable-stdio.json');
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          mcpServers: {
            example: {
              command: 'node',
              args: ['server.js'],
              auth: 'refreshable_bearer',
              refresh: {
                token_endpoint: 'https://auth.example.com/token',
                client_id_env: 'EXAMPLE_CLIENT_ID',
                client_secret_env: 'EXAMPLE_CLIENT_SECRET',
                client_auth_method: 'client_secret_post',
                refresh_skew_seconds: 300,
                access_token_env: 'EXAMPLE_ACCESS_TOKEN',
              },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    const server = servers.find((entry) => entry.name === 'example');
    expect(server?.auth).toBe('refreshable_bearer');
    expect(server?.refresh).toEqual({
      tokenEndpoint: 'https://auth.example.com/token',
      clientIdEnv: 'EXAMPLE_CLIENT_ID',
      clientSecretEnv: 'EXAMPLE_CLIENT_SECRET',
      clientAuthMethod: 'client_secret_post',
      refreshSkewSeconds: 300,
      accessTokenEnv: 'EXAMPLE_ACCESS_TOKEN',
    });
  });

  it('normalizes pre-registered OAuth client fields', async () => {
    await fs.mkdir(TEMP_DIR, { recursive: true });
    const configPath = path.join(TEMP_DIR, 'mcporter-oauth-client.json');
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          mcpServers: {
            camel: {
              baseUrl: 'https://example.com/mcp',
              auth: 'oauth',
              oauthClientId: 'client-123',
              oauthClientSecretEnv: 'OAUTH_SECRET',
              oauthTokenEndpointAuthMethod: 'client_secret_post',
            },
            snake: {
              baseUrl: 'https://example.com/mcp',
              auth: 'oauth',
              oauth_client_id: 'client-456',
              oauth_client_secret: 'secret-inline',
              oauth_token_endpoint_auth_method: 'client_secret_basic',
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const servers = await loadServerDefinitions({ configPath });
    const camel = servers.find((entry) => entry.name === 'camel');
    const snake = servers.find((entry) => entry.name === 'snake');
    expect(camel?.oauthClientId).toBe('client-123');
    expect(camel?.oauthClientSecretEnv).toBe('OAUTH_SECRET');
    expect(camel?.oauthTokenEndpointAuthMethod).toBe('client_secret_post');
    expect(snake?.oauthClientId).toBe('client-456');
    expect(snake?.oauthClientSecret).toBe('secret-inline');
    expect(snake?.oauthTokenEndpointAuthMethod).toBe('client_secret_basic');
  });

  it('resolves env placeholders in string-valued config fields', async () => {
    const originalEnv = { ...process.env };
    process.env.MCPORTER_TEST_HOST = 'api.example.test';
    process.env.MCPORTER_TEST_CLIENT_ID = 'client-from-env';
    process.env.MCPORTER_TEST_SECRET = 'secret-from-env';
    process.env.MCPORTER_TEST_HOME = 'workspace';

    try {
      await fs.mkdir(TEMP_DIR, { recursive: true });
      const configPath = path.join(TEMP_DIR, 'mcporter-env-placeholders.json');
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            mcpServers: {
              http: {
                description: 'Server on ${MCPORTER_TEST_HOST}',
                baseUrl: 'https://${MCPORTER_TEST_HOST}/mcp',
                auth: 'oauth',
                tokenCacheDir: '~/.mcporter/${MCPORTER_TEST_HOST}',
                clientName: 'mcporter-${MCPORTER_TEST_HOST}',
                oauthClientId: '${MCPORTER_TEST_CLIENT_ID}',
                oauthClientSecret: '${MCPORTER_TEST_SECRET}',
                oauthTokenEndpointAuthMethod: '${MCPORTER_TEST_AUTH_METHOD:-client_secret_post}',
                oauthRedirectUrl: 'http://127.0.0.1:3434/${MCPORTER_TEST_HOME}',
                oauthScope: 'openid ${MCPORTER_TEST_SCOPE:-email}',
              },
              stdio: {
                command: 'node',
                args: ['${MCPORTER_TEST_HOME}/server.js', '--tenant=${MCPORTER_TEST_TENANT:-default}'],
                cwd: './${MCPORTER_TEST_HOME}',
                oauthCommand: {
                  args: ['auth', 'http://localhost/${MCPORTER_TEST_HOME}/callback'],
                },
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const servers = await loadServerDefinitions({ configPath });
      const http = servers.find((entry) => entry.name === 'http');
      const stdio = servers.find((entry) => entry.name === 'stdio');

      expect(http?.description).toBe('Server on api.example.test');
      expect(http?.command.kind).toBe('http');
      expect(http?.command.kind === 'http' ? http.command.url.toString() : undefined).toBe(
        'https://api.example.test/mcp'
      );
      expect(http?.tokenCacheDir).toBe(path.join(os.homedir(), '.mcporter', 'api.example.test'));
      expect(http?.clientName).toBe('mcporter-api.example.test');
      expect(http?.oauthClientId).toBe('client-from-env');
      expect(http?.oauthClientSecret).toBe('secret-from-env');
      expect(http?.oauthTokenEndpointAuthMethod).toBe('client_secret_post');
      expect(http?.oauthRedirectUrl).toBe('http://127.0.0.1:3434/workspace');
      expect(http?.oauthScope).toBe('openid email');

      expect(stdio?.command.kind).toBe('stdio');
      expect(stdio?.command.kind === 'stdio' ? stdio.command.args : undefined).toEqual([
        'workspace/server.js',
        '--tenant=default',
      ]);
      expect(stdio?.command.kind === 'stdio' ? stdio.command.cwd : undefined).toBe(path.join(TEMP_DIR, 'workspace'));
      expect(stdio?.oauthCommand?.args).toEqual(['auth', 'http://localhost/workspace/callback']);
    } finally {
      process.env = originalEnv;
    }
  });

  it('keeps secret-bearing env, header, and Env-name fields unresolved until runtime', async () => {
    const originalEnv = { ...process.env };
    process.env.MCPORTER_TEST_HEADER = 'header-secret';
    process.env.MCPORTER_TEST_ENV = 'env-secret';
    process.env.MCPORTER_TEST_BEARER = 'bearer-secret';
    process.env.MCPORTER_TEST_SECRET_ENV_NAME = 'SECRET_ENV_VAR';

    try {
      await fs.mkdir(TEMP_DIR, { recursive: true });
      const configPath = path.join(TEMP_DIR, 'mcporter-deferred-placeholders.json');
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            mcpServers: {
              test: {
                baseUrl: 'https://example.com/mcp',
                headers: {
                  Authorization: 'Bearer ${MCPORTER_TEST_HEADER}',
                  'X-Api-Key': '${MCPORTER_TEST_HEADER}',
                },
                env: {
                  API_KEY: '${MCPORTER_TEST_ENV}',
                },
                bearerToken: '${MCPORTER_TEST_BEARER}',
                oauthClientSecretEnv: '${MCPORTER_TEST_SECRET_ENV_NAME}',
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const servers = await loadServerDefinitions({ configPath });
      const server = servers.find((entry) => entry.name === 'test');

      expect(server?.command.kind).toBe('http');
      expect(server?.command.kind === 'http' ? server.command.headers?.Authorization : undefined).toBe(
        'Bearer ${MCPORTER_TEST_BEARER}'
      );
      expect(server?.command.kind === 'http' ? server.command.headers?.['X-Api-Key'] : undefined).toBe(
        '${MCPORTER_TEST_HEADER}'
      );
      expect(server?.env?.API_KEY).toBe('${MCPORTER_TEST_ENV}');
      expect(server?.oauthClientSecretEnv).toBe('${MCPORTER_TEST_SECRET_ENV_NAME}');
    } finally {
      process.env = originalEnv;
    }
  });

  it.each(['bearerTokenEnv', 'bearer_token_env'])(
    'sends the token named by %s with the Bearer scheme',
    async (field) => {
      await fs.mkdir(TEMP_DIR, { recursive: true });
      const configPath = path.join(TEMP_DIR, 'mcporter-bearer-token-env.json');
      await fs.writeFile(
        configPath,
        JSON.stringify({
          imports: [],
          mcpServers: { test: { baseUrl: 'https://example.com/mcp', [field]: 'EXAMPLE_TOKEN' } },
        }),
        'utf8'
      );

      const [server] = await loadServerDefinitions({ configPath });
      expect(server?.bearerTokenEnv).toBe('EXAMPLE_TOKEN');
      expect(materializeHeaders({ ...server!, env: { EXAMPLE_TOKEN: 'synthetic' } })?.Authorization).toBe(
        'Bearer synthetic'
      );
      expect(() => materializeHeaders({ ...server!, env: {} })).toThrow(/EXAMPLE_TOKEN/);
    }
  );

  it('reports the config field when a required placeholder is missing', async () => {
    const originalEnv = { ...process.env };
    delete process.env.MCPORTER_TEST_MISSING_CLIENT_ID;

    try {
      await fs.mkdir(TEMP_DIR, { recursive: true });
      const configPath = path.join(TEMP_DIR, 'mcporter-missing-placeholder.json');
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            mcpServers: {
              test: {
                baseUrl: 'https://example.com/mcp',
                auth: 'oauth',
                oauthClientId: '${MCPORTER_TEST_MISSING_CLIENT_ID}',
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      await expect(loadServerDefinitions({ configPath })).rejects.toThrow(
        "Server 'test' field 'oauthClientId' has unresolved env placeholder"
      );
    } finally {
      process.env = originalEnv;
    }
  });

  it('keeps chrome-devtools ephemeral when CHROME_DEVTOOLS_URL placeholders expand during config loading', async () => {
    const originalEnv = { ...process.env };
    delete process.env.CHROME_DEVTOOLS_URL;
    process.env.CHROME_DEVTOOLS_URL_OVERRIDE = 'http://127.0.0.1:9444';

    try {
      await fs.mkdir(TEMP_DIR, { recursive: true });
      const configPath = path.join(TEMP_DIR, 'mcporter-chrome-devtools-lifecycle.json');
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            imports: [],
            mcpServers: {
              'chrome-fallback': {
                command: 'npx',
                args: [
                  '-y',
                  'chrome-devtools-mcp@latest',
                  '--browserUrl=${CHROME_DEVTOOLS_URL:-http://127.0.0.1:9222}',
                ],
              },
              'chrome-command-string': {
                command: 'npx -y chrome-devtools-mcp@latest --browserUrl=${CHROME_DEVTOOLS_URL:-http://127.0.0.1:9222}',
              },
              'chrome-explicit-keep-alive': {
                command: 'npx',
                args: [
                  '-y',
                  'chrome-devtools-mcp@latest',
                  '--browserUrl=${CHROME_DEVTOOLS_URL:-http://127.0.0.1:9222}',
                ],
                lifecycle: 'keep-alive',
              },
              'chrome-other-var': {
                command: 'npx',
                args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl', '$env:CHROME_DEVTOOLS_URL_OVERRIDE'],
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const fallbackServers = await loadServerDefinitions({ configPath });
      const byName = new Map(fallbackServers.map((entry) => [entry.name, entry]));
      const fallbackEntry = byName.get('chrome-fallback');
      expect(fallbackEntry?.lifecycle).toEqual({ mode: 'ephemeral' });
      expect(fallbackEntry?.command.kind === 'stdio' ? fallbackEntry.command.args : undefined).toEqual([
        '-y',
        'chrome-devtools-mcp@latest',
        '--browserUrl=http://127.0.0.1:9222',
      ]);
      expect(byName.get('chrome-command-string')?.lifecycle).toEqual({ mode: 'ephemeral' });
      expect(byName.get('chrome-explicit-keep-alive')?.lifecycle?.mode).toBe('keep-alive');
      expect(byName.get('chrome-other-var')?.lifecycle?.mode).toBe('keep-alive');

      process.env.CHROME_DEVTOOLS_URL = 'http://127.0.0.1:9333';
      const envConfigPath = path.join(TEMP_DIR, 'mcporter-chrome-devtools-env.json');
      await fs.writeFile(
        envConfigPath,
        JSON.stringify(
          {
            imports: [],
            mcpServers: {
              'chrome-direct-env': {
                command: 'npx',
                args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl', '$env:CHROME_DEVTOOLS_URL'],
              },
              'chrome-braced-env': {
                command: 'npx',
                args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl=${CHROME_DEVTOOLS_URL}'],
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const envServers = await loadServerDefinitions({ configPath: envConfigPath });
      const envByName = new Map(envServers.map((entry) => [entry.name, entry]));
      const directEnvEntry = envByName.get('chrome-direct-env');
      expect(directEnvEntry?.lifecycle).toEqual({ mode: 'ephemeral' });
      expect(directEnvEntry?.command.kind === 'stdio' ? directEnvEntry.command.args : undefined).toEqual([
        '-y',
        'chrome-devtools-mcp@latest',
        '--browserUrl',
        'http://127.0.0.1:9333',
      ]);
      expect(envByName.get('chrome-braced-env')?.lifecycle).toEqual({ mode: 'ephemeral' });
    } finally {
      process.env = originalEnv;
    }
  });
});
