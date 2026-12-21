import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import type { ServerDefinition } from '../src/config.js';
import { createKeepAliveRuntime } from '../src/daemon/runtime-wrapper.js';
import { DAEMON_OAUTH_FLOW_ERROR_CODE } from '../src/daemon/protocol.js';
import type { Runtime } from '../src/runtime.js';

describe('createKeepAliveRuntime', () => {
  const definitions: ServerDefinition[] = [
    {
      name: 'alpha',
      description: 'keep alive server',
      command: { kind: 'http', url: new URL('https://alpha.example.com') },
      lifecycle: { mode: 'keep-alive' },
      source: { kind: 'local', path: '/tmp' },
    },
    {
      name: 'beta',
      description: 'ephemeral server',
      command: { kind: 'http', url: new URL('https://beta.example.com') },
      source: { kind: 'local', path: '/tmp' },
    },
  ];

  function setup() {
    const runtime = {
      listServers: vi.fn(),
      getDefinition: vi.fn(),
      getDefinitions: () => definitions,
      registerDefinition: vi.fn(),
      callTool: vi.fn().mockResolvedValue('local-call'),
      listTools: vi.fn(),
      listResources: vi.fn(),
      readResource: vi.fn(),
      connect: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } satisfies Runtime;
    const daemon = {
      getServerMetadata: vi.fn().mockResolvedValue({ instructions: 'synthetic' }),
      setDefinitions: vi.fn(),
      release: vi.fn().mockResolvedValue(undefined),
      callTool: vi.fn().mockResolvedValue('daemon-call'),
      listTools: vi.fn().mockResolvedValue([{ name: 'remote-tool' }]),
      listResources: vi.fn().mockResolvedValue(['resource']),
      readResource: vi.fn().mockResolvedValue({ contents: [{ uri: 'memo://1', text: 'daemon-resource' }] }),
      closeServer: vi.fn().mockResolvedValue(undefined),
    };
    const wrapped = createKeepAliveRuntime(runtime, {
      daemonClient: daemon,
      keepAliveServers: new Set(['alpha']),
    });
    return { runtime, daemon, wrapped };
  }

  it('routes keep-alive servers through the daemon client', async () => {
    const { runtime, daemon, wrapped } = setup();

    await wrapped.callTool('alpha', 'ping', { args: { value: 1 }, timeoutMs: 4_200 });
    expect(daemon.callTool).toHaveBeenCalledWith({
      server: 'alpha',
      tool: 'ping',
      args: { value: 1 },
      timeoutMs: 4_200,
      disableOAuth: undefined,
    });

    await wrapped.listTools('alpha', { includeSchema: true });
    expect(daemon.listTools).toHaveBeenCalledWith({
      server: 'alpha',
      includeSchema: true,
      autoAuthorize: undefined,
      allowCachedAuth: true,
      disableOAuth: undefined,
      timeoutMs: undefined,
    });

    await wrapped.listTools('alpha', { allowCachedAuth: false });
    expect(daemon.listTools).toHaveBeenLastCalledWith({
      server: 'alpha',
      includeSchema: undefined,
      autoAuthorize: undefined,
      allowCachedAuth: false,
      disableOAuth: undefined,
      timeoutMs: undefined,
    });

    await wrapped.listResources('alpha', { cursor: '1' });
    expect(daemon.listResources).toHaveBeenCalledWith({
      server: 'alpha',
      params: { cursor: '1' },
      allowCachedAuth: undefined,
      disableOAuth: undefined,
    });

    await expect(wrapped.readResource('alpha', 'memo://1')).resolves.toEqual({
      contents: [{ uri: 'memo://1', text: 'daemon-resource' }],
    });
    expect(daemon.readResource).toHaveBeenCalledWith({
      server: 'alpha',
      uri: 'memo://1',
      allowCachedAuth: undefined,
      disableOAuth: undefined,
    });

    await wrapped.close('alpha');
    expect(daemon.closeServer).toHaveBeenCalledWith({ server: 'alpha' });

    await wrapped.callTool('beta', 'pong', {});
    expect(runtime.callTool).toHaveBeenCalledWith('beta', 'pong', {});

    await wrapped.close();
    expect(runtime.close).toHaveBeenCalledWith();
  });

  it('forwards auth policy through daemon metadata/operations and only connects ephemeral servers locally', async () => {
    const { runtime, daemon, wrapped } = setup();

    await wrapped.callTool('alpha', 'ping', { disableOAuth: true });
    expect(daemon.callTool).toHaveBeenCalledWith({
      server: 'alpha',
      tool: 'ping',
      args: undefined,
      timeoutMs: undefined,
      disableOAuth: true,
    });

    await wrapped.listTools('alpha', { disableOAuth: true });
    expect(daemon.listTools).toHaveBeenCalledWith({
      server: 'alpha',
      includeSchema: undefined,
      autoAuthorize: undefined,
      allowCachedAuth: true,
      disableOAuth: true,
      timeoutMs: undefined,
    });

    await wrapped.listResources('alpha', { cursor: '1', disableOAuth: true });
    expect(daemon.listResources).toHaveBeenCalledWith({
      server: 'alpha',
      params: { cursor: '1' },
      allowCachedAuth: undefined,
      disableOAuth: true,
    });

    await wrapped.readResource('alpha', 'memo://1', { disableOAuth: true });
    expect(daemon.readResource).toHaveBeenCalledWith({
      server: 'alpha',
      uri: 'memo://1',
      allowCachedAuth: undefined,
      disableOAuth: true,
    });

    await wrapped.getServerMetadata!('alpha', {
      autoAuthorize: false,
      allowCachedAuth: false,
      disableOAuth: true,
    });
    expect(daemon.getServerMetadata).toHaveBeenCalledWith({
      server: 'alpha',
      autoAuthorize: false,
      allowCachedAuth: false,
      disableOAuth: true,
      timeoutMs: undefined,
    });
    await expect(wrapped.connect('alpha', { disableOAuth: true })).rejects.toThrow('Raw connections');
    expect(runtime.connect).not.toHaveBeenCalled();
    await wrapped.connect('beta', { disableOAuth: true });
    expect(runtime.connect).toHaveBeenCalledWith('beta', { disableOAuth: true });
  });

  it('returns uncertain failures once without closing or replaying either concurrent request', async () => {
    const { daemon, wrapped } = setup();
    daemon.callTool.mockRejectedValue(new Error('transport hung up'));
    const results = await Promise.allSettled([wrapped.callTool('alpha', 'ping'), wrapped.callTool('alpha', 'pong')]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(daemon.callTool).toHaveBeenCalledTimes(2);
    expect(daemon.closeServer).not.toHaveBeenCalled();
    expect(daemon.setDefinitions).toHaveBeenCalledWith(definitions);
  });

  it.each([
    new McpError(ErrorCode.InvalidParams, 'Tool not found'),
    new Error('HTTP 401 Unauthorized'),
    Object.assign(new Error('browser launch is suppressed'), { code: DAEMON_OAUTH_FLOW_ERROR_CODE }),
  ])('returns $message without replaying or closing the server', async (error) => {
    const { daemon, wrapped } = setup();
    daemon.callTool.mockRejectedValue(error);
    await expect(wrapped.callTool('alpha', 'ping', {})).rejects.toBe(error);
    expect(daemon.callTool).toHaveBeenCalledTimes(1);
    expect(daemon.closeServer).not.toHaveBeenCalled();
  });

  it('does not restart or replay daemon operation timeouts', async () => {
    const { daemon, wrapped } = setup();
    const timeout = Object.assign(new Error('OAuth authorization timed out'), { code: 'operation_timeout' });
    daemon.listTools.mockRejectedValue(timeout);
    await expect(wrapped.listTools('alpha', { timeoutMs: 5_000 })).rejects.toBe(timeout);
    expect(daemon.listTools).toHaveBeenCalledTimes(1);
    expect(daemon.closeServer).not.toHaveBeenCalled();
  });

  it('tolerates a failed server close but releases the base runtime even if view release fails', async () => {
    const { daemon, wrapped, runtime } = setup();
    daemon.closeServer.mockRejectedValue(new Error('already stopped'));
    await wrapped.close('alpha');
    expect(runtime.close).not.toHaveBeenCalled();
    daemon.release.mockRejectedValue(new Error('failed to release'));
    await expect(wrapped.close()).rejects.toThrow('failed to release');
    expect(runtime.close).toHaveBeenCalledOnce();
  });
});
