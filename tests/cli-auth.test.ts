import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnknownServerError } from '../src/unknown-server-error.js';
import type { Runtime } from '../src/runtime.js';
import type { ServerDefinition } from '../src/config.js';
import { markOAuthFlowError } from '../src/runtime/oauth.js';

process.env.MCPORTER_DISABLE_AUTORUN = '1';
const cliModulePromise = import('../src/cli.js');

const originalExitCode = process.exitCode;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = originalExitCode;
});

const linear: ServerDefinition = {
  name: 'linear',
  command: { kind: 'http', url: new URL('https://mcp.linear.app/mcp') },
  auth: 'oauth',
};
const authorization = {
  authorizationUrl: 'https://auth.example.com/authorize?state=abc',
  redirectUrl: 'http://127.0.0.1:54321/callback',
};

function createRuntimeDouble(initial?: ServerDefinition) {
  const definitions = new Map<string, ServerDefinition>();
  if (initial) definitions.set(initial.name, initial);
  const registerDefinition = vi.fn((definition: ServerDefinition) => {
    definitions.set(definition.name, { ...definition });
  });
  const getDefinition = vi.fn((name: string) => {
    const definition = definitions.get(name);
    if (!definition) throw new UnknownServerError(`Unknown MCP server '${name}'.`);
    return definition;
  });
  const listTools = vi.fn<Runtime['listTools']>().mockResolvedValue([{ name: 'ok' }]);
  const runtime = {
    registerDefinition,
    getDefinition,
    getDefinitions: () => Array.from(definitions.values()),
    listTools,
    listServers: () => [...definitions.keys()],
    connect: vi.fn(),
    close: vi.fn(),
    callTool: vi.fn(),
    readResource: vi.fn(),
    listResources: vi.fn(),
  } satisfies Runtime;
  return { runtime, listTools };
}

describe('mcporter auth ad-hoc support', () => {
  it('registers ad-hoc HTTP servers via --http-url', async () => {
    const { handleAuth } = await cliModulePromise;
    const { runtime, listTools } = createRuntimeDouble();

    await handleAuth(runtime, ['--http-url', 'https://mcp.deepwiki.com/sse']);

    expect(listTools).toHaveBeenCalledWith('mcp-deepwiki-com-sse', { autoAuthorize: true, timeoutMs: 300_000 });
  });

  it('accepts bare URLs as the auth target', async () => {
    const { handleAuth } = await cliModulePromise;
    const { runtime, listTools } = createRuntimeDouble();

    await handleAuth(runtime, ['https://mcp.supabase.com/mcp']);

    expect(listTools).toHaveBeenCalledWith('mcp-supabase-com-mcp', { autoAuthorize: true, timeoutMs: 300_000 });
  });

  it('reuses configured servers when auth target is a URL', async () => {
    const { handleAuth } = await cliModulePromise;
    const { runtime, listTools } = createRuntimeDouble({
      name: 'vercel',
      command: { kind: 'http', url: new URL('https://mcp.vercel.com') },
      tokenCacheDir: '/tmp/cache',
    });
    await handleAuth(runtime, ['https://mcp.vercel.com']);
    expect(listTools).toHaveBeenCalledWith('vercel', { autoAuthorize: true, timeoutMs: 300_000 });
    expect(runtime.registerDefinition).not.toHaveBeenCalled();
  });

  it.each([
    { args: ['--no-browser'], env: undefined },
    { args: ['--browser', 'none'], env: undefined },
    { args: [], env: 'yes' },
  ])('suppresses browser launch for $args with MCPORTER_OAUTH_NO_BROWSER=$env', async ({ args, env }) => {
    vi.stubEnv('MCPORTER_OAUTH_NO_BROWSER', env);
    const { handleAuth } = await cliModulePromise;
    const { runtime, listTools } = createRuntimeDouble(linear);
    await handleAuth(runtime, ['linear', ...args]);
    expect(listTools).toHaveBeenCalledWith(
      'linear',
      expect.objectContaining({
        autoAuthorize: true,
        oauthSessionOptions: expect.objectContaining({ suppressBrowserLaunch: true }),
      })
    );
  });

  it('rejects unsupported --browser values', async () => {
    const { handleAuth } = await cliModulePromise;
    const { runtime } = createRuntimeDouble(linear);
    await expect(handleAuth(runtime, ['linear', '--browser', 'auto'])).rejects.toThrow(/--browser must be 'none'/);
  });

  it.each(['warn', 'info'] as const)('prints only the authorization URL to stdout at %s level', async (level) => {
    const { handleAuth } = await cliModulePromise;
    const { getActiveLogger, setLogLevel } = await import('../src/cli/logger-context.js');
    const { runtime, listTools } = createRuntimeDouble(linear);
    listTools.mockImplementation(async (_, options) => {
      await options?.oauthSessionOptions?.onAuthorizationUrl?.(authorization);
      getActiveLogger().info('runtime OAuth status');
      return [{ name: 'ok' }];
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      setLogLevel(level);
      await handleAuth(runtime, ['linear', '--no-browser']);
      expect(log.mock.calls).toEqual([[authorization.authorizationUrl]]);
    } finally {
      setLogLevel('warn');
    }
  });

  it('prints auth-start JSON once and keeps later failures off stdout', async () => {
    const { handleAuth } = await cliModulePromise;
    const { runtime, listTools } = createRuntimeDouble(linear);
    listTools.mockImplementation(async (_, options) => {
      await options?.oauthSessionOptions?.onAuthorizationUrl?.(authorization);
      throw new Error('OAuth authorization timed out');
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleAuth(runtime, ['linear', '--json', '--no-browser']);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]?.[0] ?? '{}')).toEqual(authorization);
    expect(error).toHaveBeenCalledWith("Failed to authorize 'linear': OAuth authorization timed out");
    expect(process.exitCode).toBe(1);
  });

  it('emits JSON envelopes when auth fails and --json is provided', async () => {
    const { handleAuth } = await cliModulePromise;
    const { runtime, listTools } = createRuntimeDouble({ ...linear, auth: undefined });
    listTools.mockRejectedValue(new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:9000'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(handleAuth(runtime, ['linear', '--json'])).resolves.toBeUndefined();

    expect(process.exitCode).toBe(1);
    const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
    expect(payload.server).toBe('linear');
    expect(payload.issue.kind).toBe('offline');
  });

  it('does not retry OAuth flow errors that already reached the browser-flow path', async () => {
    const { handleAuth } = await cliModulePromise;
    const { runtime, listTools } = createRuntimeDouble({
      name: 'figma',
      command: { kind: 'http', url: new URL('https://mcp.figma.com/mcp') },
    });
    listTools.mockRejectedValue(
      markOAuthFlowError(
        new Error('OAuth authorization for figma did not produce an authorization URL. Last error: HTTP 403')
      )
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handleAuth(runtime, ['figma', '--json']);

    expect(listTools).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Retrying with browser flow'));
  });
});

describe('auth stdio operands and output options', () => {
  it.each(['--', '--json', '--output'])('preserves stdio operand %s while consuming later output', async (operand) => {
    const { handleAuth } = await cliModulePromise;
    const { runtime } = createRuntimeDouble();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleAuth(runtime, [
        '--stdio',
        'npm',
        '--stdio-arg',
        'exec',
        `--stdio-arg=${operand}`,
        '--stdio-arg',
        'pkg',
        '--output',
        'json',
      ]);
      const definition = runtime.getDefinitions()[0];
      expect(definition?.command).toMatchObject({ kind: 'stdio', command: 'npm', args: ['exec', operand, 'pkg'] });
      expect(runtime.getDefinitions()).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });
});

describe('auth server name heuristic', () => {
  it.each([
    { input: 'vercek', resolved: 'vercel', stderr: '[mcporter] Auto-corrected server name to vercel (input: vercek).' },
    { input: 'Vercel', resolved: 'vercel', stderr: '[mcporter] Auto-corrected server name to vercel (input: Vercel).' },
  ])('auto-corrects $input to a configured server', async ({ input, resolved, stderr }) => {
    const { handleAuth } = await cliModulePromise;
    const { runtime, listTools } = createRuntimeDouble();
    runtime.registerDefinition({
      name: 'vercel',
      command: { kind: 'http', url: new URL('https://mcp.vercel.com') },
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await handleAuth(runtime, [input]);
      expect(listTools).toHaveBeenCalledWith(resolved, { autoAuthorize: true, timeoutMs: 300_000 });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(stderr));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    { input: 'vrcl-prod', servers: ['vercel'], hint: '[mcporter] Did you mean vercel?' },
    { input: 'linear', servers: [], hint: undefined },
    { input: '测试', servers: ['生产'], hint: '[mcporter] Did you mean 生产?' },
  ])('rejects $input as a usage error without starting OAuth', async ({ input, servers, hint }) => {
    const { handleAuth } = await cliModulePromise;
    const { CliUsageError } = await import('../src/cli/errors.js');
    const { runtime, listTools } = createRuntimeDouble();
    for (const name of servers) {
      runtime.registerDefinition({
        name,
        command: { kind: 'http', url: new URL('https://mcp.vercel.com') },
      });
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failure = handleAuth(runtime, [input]);
      await expect(failure).rejects.toBeInstanceOf(CliUsageError);
      await expect(failure).rejects.toThrow(`Unknown MCP server '${input}'.`);
      expect(listTools).not.toHaveBeenCalled();
      if (hint) {
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(hint));
      } else {
        expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('Did you mean'));
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
