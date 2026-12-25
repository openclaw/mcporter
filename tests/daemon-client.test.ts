import { privateFixtureDirectory } from './helpers/private-directory.js';
import fs from 'node:fs/promises';
import net from 'node:net';
import { expect, it, vi } from 'vitest';
import { DaemonClient, resolveDaemonPaths } from '../src/daemon/client.js';
import { secureDaemonDirectory } from '../src/daemon/paths.js';
import { authenticateServer, daemonKey, SocketFrames } from '../src/daemon/socket-rpc.js';
import type { DaemonRequest } from '../src/daemon/protocol.js';
import { singletonFixture } from './helpers/singleton.js';
import { startOAuthFixture } from './helpers/oauth-fixture.js';
import * as rpc from '../src/daemon/socket-rpc.js';
it('refuses to send tool arguments to a pre-upgrade daemon without precision support', async () => {
  const f = await singletonFixture();
  const client = f.client();
  const oldStatus = { ...f.host.status() };
  delete oldStatus.numericPrecision;
  const transport = client as unknown as { sendRequest: (method: string, ...args: unknown[]) => Promise<unknown> };
  const request = vi.spyOn(transport, 'sendRequest').mockResolvedValue(oldStatus);
  try {
    await expect(client.status()).resolves.toEqual(oldStatus);
    request.mockClear();
    await expect(client.callTool({ server: 'fixture', tool: 'identity' })).rejects.toThrow(
      'Daemon predates numeric precision checks'
    );
    expect(request.mock.calls.map(([method]) => method)).toEqual(['status']);
    expect(f.host.status().views).toBe(0);
  } finally {
    request.mockRestore();
    await f.close();
  }
});
it('requires bearer support only for the selected HTTP target and rechecks it after a daemon upgrade', async () => {
  const f = await singletonFixture();
  const remote = await startOAuthFixture({ acceptAuthenticatedMcp: true });
  const client = f.client();
  client.setDefinitions([
    f.definition,
    {
      ...f.definition,
      name: 'remote',
      command: { kind: 'http', url: new URL(remote.serverUrl) },
      bearerTokenEnv: 'FIXTURE_TOKEN',
      env: { FIXTURE_TOKEN: 'synthetic-access-token' },
    },
  ]);
  const send = rpc.requestDaemon;
  let upgraded = false;
  const spy = vi.spyOn(rpc, 'requestDaemon').mockImplementation(async (...args) => {
    const response = await send(...args);
    if (!upgraded && args[1].method === 'status' && response.ok && typeof response.result === 'object')
      return { ...response, result: { ...response.result, supportsBearerTokenEnv: undefined } };
    return response;
  });
  try {
    await client.closeServer({ server: 'fixture' });
    await expect(client.listTools({ server: 'remote' })).rejects.toThrow(/bearerTokenEnv.*mcporter daemon stop/);
    expect(spy.mock.calls.some(([, request]) => request.method === 'listTools')).toBe(false);
    upgraded = true;
    await expect(client.listTools({ server: 'remote', disableOAuth: true })).resolves.toEqual([]);
  } finally {
    spy.mockRestore();
    await client.release();
    await f.close();
    await remote.close();
  }
});

it('refuses to send native headers through a daemon that would drop them', async () => {
  const f = await singletonFixture();
  const client = f.client();
  client.setDefinitions([
    {
      name: 'remote',
      command: { kind: 'http', url: new URL('http://127.0.0.1:1/mcp') },
      lifecycle: { mode: 'keep-alive' },
      envHttpHeaders: { 'X-Api-Key': 'FIXTURE_KEY' },
    },
    {
      name: 'empty',
      command: { kind: 'http', url: new URL('http://127.0.0.1:1/mcp') },
      lifecycle: { mode: 'keep-alive' },
      httpHeaders: {},
    },
  ]);
  const send = rpc.requestDaemon;
  const spy = vi.spyOn(rpc, 'requestDaemon').mockImplementation(async (...args) => {
    const response = await send(...args);
    if (args[1].method === 'status' && response.ok && typeof response.result === 'object')
      return { ...response, result: { ...response.result, supportsHttpHeaders: undefined } };
    return response;
  });
  try {
    await expect(client.listTools({ server: 'remote' })).rejects.toThrow(/envHttpHeaders.*mcporter daemon stop/);
    expect(spy.mock.calls.some(([, request]) => request.method === 'listTools')).toBe(false);
    await expect(client.listTools({ server: 'empty' })).rejects.not.toThrow(/mcporter daemon stop/);
  } finally {
    spy.mockRestore();
    await client.release();
    await f.close();
  }
});

it('reports required bearer variable names through the daemon without exposing invalid values', async () => {
  const f = await singletonFixture();
  const client = f.client();
  vi.stubEnv('MCPORTER_FIXTURE_TOKEN', undefined);
  try {
    for (const token of [undefined, '  ', 'synthetic\r\ninvalid']) {
      client.setDefinitions([
        {
          name: 'remote',
          command: { kind: 'http', url: new URL('http://127.0.0.1:1/mcp') },
          lifecycle: { mode: 'keep-alive' },
          bearerTokenEnv: 'MCPORTER_FIXTURE_TOKEN',
          env: token === undefined ? {} : { MCPORTER_FIXTURE_TOKEN: token },
        },
      ]);
      const call = client.listTools({ server: 'remote', disableOAuth: true, allowCachedAuth: true });
      await expect(call).rejects.toThrow(/MCPORTER_FIXTURE_TOKEN.*remote/);
      await expect(call).rejects.not.toThrow(/synthetic/);
    }
  } finally {
    vi.unstubAllEnvs();
    await client.release();
    await f.close();
  }
});

it('reports a live compatible host and restores missing metadata through mutual authentication', async () => {
  const f = await singletonFixture();
  try {
    const c = f.client();
    const before = await c.status();
    await fs.unlink(f.paths.metadataPath);
    expect((await c.status())?.generation).toBe(before?.generation);
  } finally {
    await f.close();
  }
});

it('rechecks the daemon after failed registration preparation', async () => {
  const f = await singletonFixture();
  const client = f.client();
  const metadata = await fs.readFile(f.paths.metadataPath, 'utf8');
  try {
    await fs.writeFile(f.paths.metadataPath, JSON.stringify({ ...JSON.parse(metadata), protocolVersion: -1 }));
    await expect(client.listTools({ server: 'fixture' })).rejects.toThrow('deliberate daemon cutover');
    expect(f.host.status().views).toBe(0);
    await fs.writeFile(f.paths.metadataPath, metadata);
    await expect(client.listTools({ server: 'fixture' })).resolves.toBeDefined();
    await client.release();
    expect(f.host.status().views).toBe(0);
  } finally {
    await fs.writeFile(f.paths.metadataPath, metadata);
    await client.release();
    await f.close();
  }
});

it.each([undefined, 2])('keeps generic operations usable in a mixed view on relay version %s', async (version) => {
  const f = await singletonFixture();
  const actual = rpc.requestDaemon;
  const spy = vi.spyOn(rpc, 'requestDaemon').mockImplementation(async (...args) => {
    const response = await actual(...args);
    if (args[1].method === 'status' && response.ok && response.result && typeof response.result === 'object')
      return { ...response, result: { ...response.result, relayRuntimeIdentityVersion: version } };
    return response;
  });
  const client = f.client();
  client.setDefinitions([
    f.definition,
    {
      ...f.definition,
      name: 'chrome-devtools',
      command: { kind: 'stdio', command: 'npx', args: ['chrome-devtools-mcp', '--autoConnect'], cwd: f.root },
    },
  ]);
  try {
    await expect(client.listTools({ server: 'chrome-devtools' })).rejects.toThrow('mcporter daemon stop');
    expect(spy.mock.calls.filter(([, request]) => request.method === 'registerView')).toHaveLength(0);
    expect(f.host.status().servers).toEqual([]);
    await expect(client.listTools({ server: 'fixture' })).resolves.toBeDefined();
    await expect(client.listTools({ server: 'chrome-devtools' })).rejects.toThrow('mcporter daemon stop');
    await expect(client.callTool({ server: 'fixture', tool: 'identity' })).resolves.toBeDefined();
    expect(spy.mock.calls.filter(([, request]) => request.method === 'registerView')).toHaveLength(2);
    expect(
      spy.mock.calls.some(
        ([, request]) =>
          request.method === 'listTools' && (request.params as { server?: string })?.server === 'chrome-devtools'
      )
    ).toBe(false);
    expect(f.host.status().servers).toHaveLength(1);
  } finally {
    await client.release();
    spy.mockRestore();
    await f.close();
  }
});

it('rechecks relay capabilities after the instructed daemon cutover', async () => {
  const f = await singletonFixture();
  const actual = rpc.requestDaemon;
  let compatible = false;
  const spy = vi.spyOn(rpc, 'requestDaemon').mockImplementation(async (...args) => {
    const response = await actual(...args);
    if (
      !compatible &&
      args[1].method === 'status' &&
      response.ok &&
      response.result &&
      typeof response.result === 'object'
    )
      return { ...response, result: { ...response.result, relayRuntimeIdentityVersion: 2 } };
    return response;
  });
  const client = f.client({
    ...f.definition,
    name: 'chrome-devtools',
    command: { kind: 'stdio', command: 'npx', args: ['chrome-devtools-mcp', '--autoConnect'], cwd: f.root },
  });
  try {
    await expect(client.closeServer({ server: 'chrome-devtools' })).rejects.toThrow('mcporter daemon stop');
    expect(f.host.status().views).toBe(0);
    compatible = true;
    await expect(client.closeServer({ server: 'chrome-devtools' })).resolves.toBeUndefined();
    expect(spy.mock.calls.filter(([, request]) => request.method === 'status')).toHaveLength(2);
    expect(spy.mock.calls.filter(([, request]) => request.method === 'closeServer')).toHaveLength(1);
    await client.release();
    expect(f.host.status().views).toBe(0);
  } finally {
    await client.release();
    spy.mockRestore();
    await f.close();
  }
});

it('does not dispatch Chrome when the verified daemon changes before registration', async () => {
  const f = await singletonFixture();
  const actual = rpc.requestDaemon;
  const spy = vi.spyOn(rpc, 'requestDaemon').mockImplementation(async (...args) => {
    const response = await actual(...args);
    if (args[1].method === 'status' && response.ok && response.result && typeof response.result === 'object')
      return { ...response, result: { ...response.result, generation: 'retired-generation' } };
    return response;
  });
  try {
    const client = f.client({
      ...f.definition,
      name: 'chrome-devtools',
      command: { kind: 'stdio', command: 'npx', args: ['chrome-devtools-mcp', '--autoConnect'], cwd: f.root },
    });
    await expect(client.listTools({ server: 'chrome-devtools' })).rejects.toMatchObject({
      code: 'daemon_generation_changed',
    });
    expect(spy.mock.calls.filter(([, request]) => request.method === 'listTools')).toHaveLength(0);
    await client.release();
    expect(f.host.status().views).toBe(0);
    expect(f.host.status().servers).toEqual([]);
  } finally {
    spy.mockRestore();
    await f.close();
  }
});
it('checks Chrome generation when a generic operation already registered the mixed view', async () => {
  const f = await singletonFixture();
  const actual = rpc.requestDaemon;
  const spy = vi.spyOn(rpc, 'requestDaemon').mockImplementation(async (...args) => {
    const response = await actual(...args);
    if (args[1].method === 'status' && response.ok && response.result && typeof response.result === 'object')
      return { ...response, result: { ...response.result, generation: 'retired-generation' } };
    return response;
  });
  const client = f.client();
  client.setDefinitions([
    f.definition,
    {
      ...f.definition,
      name: 'chrome-devtools',
      command: { kind: 'stdio', command: 'npx', args: ['chrome-devtools-mcp', '--autoConnect'], cwd: f.root },
    },
  ]);
  try {
    await client.listTools({ server: 'fixture' });
    await expect(client.listTools({ server: 'chrome-devtools' })).rejects.toMatchObject({
      code: 'daemon_generation_changed',
    });
    expect(
      spy.mock.calls.some(
        ([, request]) =>
          request.method === 'listTools' && (request.params as { server?: string })?.server === 'chrome-devtools'
      )
    ).toBe(false);
    await client.release();
    expect(f.host.status().views).toBe(0);
  } finally {
    spy.mockRestore();
    await f.close();
  }
});
it('does not disclose resolved context to an impostor socket listener', async () => {
  const root = await privateFixtureDirectory('mcp-impostor-');
  const previous = process.env.MCPORTER_DAEMON_DIR;
  process.env.MCPORTER_DAEMON_DIR = root;
  await secureDaemonDirectory();
  const { socketPath } = resolveDaemonPaths('');
  let captured = '';
  const server = net.createServer((socket) =>
    socket.on('data', (chunk) => {
      captured += chunk.toString();
      socket.end('{"nonce":"invalid","proof":"invalid"}\n');
    })
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    const c = new DaemonClient({ configPath: '' });
    c.setDefinitions([
      {
        name: 'secret-fixture',
        command: { kind: 'http', url: new URL('https://synthetic.invalid') },
        env: { TEST_SECRET: 'synthetic-secret' },
      },
    ]);
    await expect(c.callTool({ server: 'secret-fixture', tool: 'x' })).rejects.toThrow(/authentication/);
    await expect(c.stop()).rejects.toThrow(/authentication/);
    expect(captured).toContain('hello');
    expect(captured).not.toContain('synthetic-secret');
    expect(captured).not.toContain('registerView');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env.MCPORTER_DAEMON_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('accepts an orderly disconnect after an authenticated stop request', async () => {
  const root = await privateFixtureDirectory('mcp-stop-eof-');
  const previous = process.env.MCPORTER_DAEMON_DIR;
  process.env.MCPORTER_DAEMON_DIR = root;
  const key = await daemonKey();
  const { socketPath } = resolveDaemonPaths('');
  const handled = Promise.withResolvers<DaemonRequest>();
  void handled.promise.catch(() => {});
  const server = net.createServer((socket) => {
    const frames = new SocketFrames(socket);
    void (async () => {
      await authenticateServer(frames, key);
      const request = (await frames.read()) as DaemonRequest;
      handled.resolve(request);
      socket.end();
    })().catch((error: Error) => {
      handled.reject(error);
      socket.destroy(error);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    await expect(new DaemonClient({ configPath: '' }).stop()).resolves.toBeUndefined();
    expect(await handled.promise).toMatchObject({ method: 'stop' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    key.fill(0);
    if (previous === undefined) delete process.env.MCPORTER_DAEMON_DIR;
    else process.env.MCPORTER_DAEMON_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('rejects EOF before authentication even for daemon stop', async () => {
  const root = await privateFixtureDirectory('mcp-stop-auth-eof-');
  const previous = process.env.MCPORTER_DAEMON_DIR;
  process.env.MCPORTER_DAEMON_DIR = root;
  await secureDaemonDirectory();
  const { socketPath } = resolveDaemonPaths('');
  const server = net.createServer((socket) => socket.once('data', () => socket.end()));
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    await expect(new DaemonClient({ configPath: '' }).stop()).rejects.toThrow(/authentication/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previous === undefined) delete process.env.MCPORTER_DAEMON_DIR;
    else process.env.MCPORTER_DAEMON_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
