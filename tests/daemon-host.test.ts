import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DaemonBroker } from '../src/daemon/broker.js';
import {
  BrowserProtocolMinimumError,
  BrowserProtocolStateError,
  retainBrowserProtocolMinimum,
} from '../src/daemon/browser-protocol-minimum.js';
import { UnsupportedNumericPrecisionError } from '../src/json-precision.js';
import { singletonFixture, fixtureResult } from './helpers/singleton.js';
it('preserves protocol-minimum recovery guidance over daemon IPC while redacting unrelated errors', async () => {
  const f = await singletonFixture();
  const client = f.client();
  const alias = 'a'.repeat(64);
  await retainBrowserProtocolMinimum([alias], 3);
  const invoke = vi.spyOn(DaemonBroker.prototype, 'invokeWithNotices');
  try {
    invoke.mockImplementationOnce(async () => {
      await retainBrowserProtocolMinimum([alias], 2);
      throw new Error('expected protocol minimum rejection');
    });
    await expect(client.listTools({ server: 'fixture' })).rejects.toMatchObject({
      code: 'browser_protocol_minimum',
      message: expect.stringContaining(new BrowserProtocolMinimumError().message),
    });
    invoke.mockRejectedValueOnce(Object.assign(new Error('synthetic-secret'), { code: 'browser_protocol_minimum' }));
    await expect(client.listTools({ server: 'fixture' })).rejects.toMatchObject({
      code: 'browser_protocol_minimum',
      message: 'MCP operation failed (browser_protocol_minimum); the request was not replayed.',
    });
    invoke.mockRejectedValueOnce(new BrowserProtocolStateError(1));
    await expect(client.listTools({ server: 'fixture' })).rejects.toMatchObject({
      code: 'browser_protocol_state_unsupported',
      message: new BrowserProtocolStateError(1).message,
    });
    invoke.mockRejectedValueOnce(
      Object.assign(new Error('synthetic-secret'), { code: 'browser_protocol_state_unsupported' })
    );
    await expect(client.listTools({ server: 'fixture' })).rejects.toMatchObject({
      code: 'browser_protocol_state_unsupported',
      message: 'MCP operation failed (browser_protocol_state_unsupported); the request was not replayed.',
    });
  } finally {
    invoke.mockRestore();
    await client.release();
    await f.close();
  }
});
it.each([
  new UnsupportedNumericPrecisionError(),
  Object.assign(new Error('Untrusted upstream detail'), {
    code: -32099,
    data: { code: 'UNSUPPORTED_NUMERIC_PRECISION' },
  }),
])('returns a stable precision error through the daemon boundary', async (error) => {
  const f = await singletonFixture();
  const invoke = vi.spyOn(DaemonBroker.prototype, 'invokeWithNotices').mockRejectedValue(error);
  try {
    await expect(f.client().callTool({ server: 'fixture', tool: 'identity' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_NUMERIC_PRECISION',
      message: new UnsupportedNumericPrecisionError().message,
    });
  } finally {
    invoke.mockRestore();
    await f.close();
  }
});
it('starts an empty global host and enforces per-view filters on advertisements and direct calls', async () => {
  const f = await singletonFixture();
  try {
    expect(f.host.status().servers).toHaveLength(0);
    const limited = f.client({ ...f.definition, name: 'limited', blockedTools: ['secret'] });
    const allowed = f.client();
    expect(
      ((await limited.listTools({ server: 'limited' })) as Array<{ name: string }>).map((t) => t.name)
    ).not.toContain('secret');
    await expect(limited.callTool({ server: 'limited', tool: 'secret' })).rejects.toMatchObject({
      code: 'tool_not_allowed',
    });
    const first = fixtureResult(await allowed.callTool({ server: 'fixture', tool: 'secret' }));
    expect(fixtureResult(await limited.callTool({ server: 'limited', tool: 'identity' })).id).toBe(first.id);
    expect(f.host.status().servers).toHaveLength(1);
  } finally {
    await f.close();
  }
});
it('rejects malformed snapshots, expired bindings and stale generation handles', async () => {
  const b = new DaemonBroker();
  expect(() => b.register({ definitions: [{ name: 'bad' }] })).toThrow();
  const handle = b.register({ definitions: [] });
  b.release({ id: 'a', method: 'releaseView', params: {}, ...handle });
  await expect(b.invoke({ id: 'b', method: 'listTools', params: { server: 'x' }, ...handle })).rejects.toMatchObject({
    code: 'view_expired',
  });
  await expect(
    b.invoke({ id: 'b', method: 'listTools', params: { server: 'x' }, ...handle, generation: 'old' })
  ).rejects.toMatchObject({ code: 'daemon_generation_changed' });
});

it.each([
  ['selected alias', ['selected'], 0],
  ['all aliases', [], 4],
] as const)('logs activity for %s when views share a connection', async (_label, logServers, excludedLogCount) => {
  const f = await singletonFixture({ logServers: [...logServers] });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const excluded = f.client({ ...f.definition, name: 'excluded' });
    const selected = f.client({ ...f.definition, name: 'selected' });
    await excluded.listTools({ server: 'excluded' });
    await excluded.callTool({ server: 'excluded', tool: 'identity' });
    expect(output).toHaveBeenCalledTimes(excludedLogCount);
    output.mockClear();
    await selected.listTools({ server: 'selected' });
    await selected.callTool({ server: 'selected', tool: 'identity' });
    expect(output).toHaveBeenCalledTimes(4);
    expect(f.host.status().servers).toHaveLength(1);
    await f.host.close();
    const log = await fs.readFile(path.join(f.root, 'daemon.log'), 'utf8');
    expect(log.trim().split('\n')).toHaveLength(4 + excludedLogCount);
  } finally {
    await f.close().finally(() => output.mockRestore());
  }
});
