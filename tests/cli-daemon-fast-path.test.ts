import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.MCPORTER_DISABLE_AUTORUN = '1';

const mocks = vi.hoisted(() => {
  const daemonCallTool = vi.fn();
  const daemonListTools = vi.fn();
  const daemonCloseServer = vi.fn();
  const DaemonClient = vi.fn(function MockDaemonClient() {
    return {
      callTool: daemonCallTool,
      listTools: daemonListTools,
      listResources: vi.fn(),
      readResource: vi.fn(),
      closeServer: daemonCloseServer,
    };
  });
  return {
    DaemonClient,
    createRuntime: vi.fn(),
    daemonCallTool,
    daemonListTools,
    daemonCloseServer,
  };
});

vi.mock('../src/daemon/client.js', () => ({
  DaemonClient: mocks.DaemonClient,
}));

vi.mock('../src/runtime.js', () => ({
  MCPORTER_VERSION: 'test',
  createRuntime: mocks.createRuntime,
}));

const originalEnv = { ...process.env };

describe('daemon call fast path', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    mocks.DaemonClient.mockClear();
    mocks.createRuntime.mockClear();
    mocks.daemonCallTool.mockReset().mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
    });
    mocks.daemonListTools.mockReset().mockResolvedValue([]);
    mocks.daemonCloseServer.mockReset().mockResolvedValue(undefined);
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('routes explicit default keep-alive calls without building the full runtime', async () => {
    const { runCli } = await import('../src/cli.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCli(['call', 'chrome-devtools.list_pages', '--output', 'json']);

    expect(mocks.createRuntime).not.toHaveBeenCalled();
    expect(mocks.DaemonClient).toHaveBeenCalledWith(
      expect.objectContaining({
        configExplicit: false,
      })
    );
    expect(mocks.daemonCallTool).toHaveBeenCalledWith({
      server: 'chrome-devtools',
      tool: 'list_pages',
      args: {},
      timeoutMs: 300_000,
    });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"text": "ok"'));
  });

  it('also routes inferred call tokens through the daemon fast path', async () => {
    const { runCli } = await import('../src/cli.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCli(['chrome-devtools.list_pages', '--output', 'json']);

    expect(mocks.createRuntime).not.toHaveBeenCalled();
    expect(mocks.daemonCallTool).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'chrome-devtools',
        tool: 'list_pages',
      })
    );
  });

  it('uses normal call handling to schema-validate generic long tool flags', async () => {
    mocks.daemonListTools.mockResolvedValue([
      {
        name: 'list_pages',
        inputSchema: { type: 'object', properties: { includeHidden: { type: 'boolean' } } },
      },
    ]);
    const { runCli } = await import('../src/cli.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCli(['call', 'chrome-devtools.list_pages', '--include-hidden', 'true', '--output', 'json']);

    expect(mocks.daemonListTools).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'chrome-devtools',
        includeSchema: true,
        autoAuthorize: true,
        allowCachedAuth: true,
      })
    );
    expect(mocks.daemonCallTool).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'chrome-devtools',
        tool: 'list_pages',
        args: { includeHidden: true },
        timeoutMs: 300_000,
      })
    );
  });

  it('keeps --params JSON calls on the simple daemon fast path', async () => {
    const { runCli } = await import('../src/cli.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await runCli(['call', 'chrome-devtools.list_pages', '--params', '{"limit":5}', '--output', 'json']);

    expect(mocks.daemonListTools).not.toHaveBeenCalled();
    expect(mocks.daemonCallTool).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'chrome-devtools',
        tool: 'list_pages',
        args: { limit: 5 },
      })
    );
  });

  it.each(['--mcp', '--server'])('reports failed tool calls on the daemon path with %s', async (flag) => {
    const { runCli } = await import('../src/cli.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.daemonCallTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Failed' }], isError: true });
    await runCli(['call', flag, 'playwright', '--tool', 'fixture']);
    expect(mocks.createRuntime).not.toHaveBeenCalled();
    expect(mocks.daemonCallTool).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });

  it.each(['list_tools', 'help'])('keeps %s shortcuts on the normal call path', async (tool) => {
    mocks.createRuntime.mockRejectedValue(new Error('runtime path used'));
    const { runCli } = await import('../src/cli.js');

    await expect(runCli(['call', '--mcp', 'playwright', '--tool', tool])).rejects.toThrow('runtime path used');
    expect(mocks.daemonCallTool).not.toHaveBeenCalled();
  });

  it('keeps HTTP selectors with a keep-alive name hint on the runtime path', async () => {
    mocks.createRuntime.mockRejectedValue(new Error('runtime path used'));
    const { runCli } = await import('../src/cli.js');

    await expect(runCli(['call', 'https://example.invalid/mcp', 'echo', 'server=playwright'])).rejects.toThrow(
      'runtime path used'
    );
    expect(mocks.DaemonClient).not.toHaveBeenCalled();
  });

  it('leaves CloudBase calls on the config-aware runtime path', async () => {
    mocks.createRuntime.mockRejectedValue(new Error('runtime path used'));
    const { runCli } = await import('../src/cli.js');

    await expect(runCli(['call', 'cloudbase.auth', '--output', 'json'])).rejects.toThrow('runtime path used');

    expect(mocks.createRuntime).toHaveBeenCalled();
    expect(mocks.daemonCallTool).not.toHaveBeenCalled();
  });

  it.each([
    ['--http-url=https://mcp.example.com/mcp'],
    ['--sse', 'https://mcp.example.com/sse'],
    ['--stdio=bun run ./server.ts'],
  ])('leaves ad-hoc %s calls on the runtime path', async (...flags) => {
    mocks.createRuntime.mockRejectedValue(new Error('runtime path used'));
    const { runCli } = await import('../src/cli.js');

    await expect(runCli(['call', ...flags, 'chrome-devtools.list_pages', '--output', 'json'])).rejects.toThrow(
      'runtime path used'
    );

    expect(mocks.createRuntime).toHaveBeenCalled();
    expect(mocks.daemonCallTool).not.toHaveBeenCalled();
  });

  it.each([
    ['--http-url=https://mcp.example.com/mcp'],
    ['--sse', 'https://mcp.example.com/sse'],
    ['--stdio', 'bun run ./server.ts'],
  ])('leaves ad-hoc %s calls after the selector on the runtime path', async (...flags) => {
    mocks.createRuntime.mockRejectedValue(new Error('runtime path used'));
    const { runCli } = await import('../src/cli.js');

    await expect(runCli(['call', 'chrome-devtools.list_pages', ...flags, '--output', 'json'])).rejects.toThrow(
      'runtime path used'
    );

    expect(mocks.createRuntime).toHaveBeenCalled();
    expect(mocks.daemonCallTool).not.toHaveBeenCalled();
  });

  it.each(['MCPORTER_RECORD', 'MCPORTER_REPLAY'] as const)(
    'bypasses the daemon fast path while %s is active',
    async (modeEnv) => {
      process.env[modeEnv] = 'demo';
      mocks.createRuntime.mockRejectedValue(new Error('runtime path used'));
      const { runCli } = await import('../src/cli.js');

      await expect(runCli(['call', 'chrome-devtools.list_pages', '--output', 'json'])).rejects.toThrow(
        'runtime path used'
      );

      expect(mocks.createRuntime).toHaveBeenCalled();
      expect(mocks.daemonCallTool).not.toHaveBeenCalled();
    }
  );
});
