import { createServer, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { createCallResult } from '../src/result-utils.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
// @ts-expect-error synthetic wire fixture deliberately emits raw JSON numeric tokens.
import { digits, responseFor } from './fixtures/precision-rpc.mjs';

it('dispatches valid HTTP batch siblings while reporting an uncorrelated precision error', async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      '[{"jsonrpc":"2.0","id":1,"result":{"ok":true}},{"jsonrpc":"2.0","id":2,"result":{"x":9007199254740993}},{"jsonrpc":"2.0","id":0.99999999999999999,"result":{}}]'
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture address');
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
  const received: unknown[] = [];
  const errors: Error[] = [];
  transport.onmessage = (message) => received.push(message);
  transport.onerror = (error) => errors.push(error);
  try {
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(received).toEqual([
      { jsonrpc: '2.0', id: 1, result: { ok: true } },
      {
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32099, message: expect.any(String), data: { code: 'UNSUPPORTED_NUMERIC_PRECISION' } },
      },
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('Unsupported numeric precision');
  } finally {
    await transport.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('retains legacy discovery fallback for non-RPC HTTP error bodies', async () => {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      const request = JSON.parse(body);
      methods.push(request.method);
      if (request.method === 'server/discover') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(`{"error":{"code":404,"message":"Not found"},"requestId":${digits}}`);
      } else {
        const response = responseFor(request);
        res.writeHead(response ? 200 : 202, { 'content-type': 'application/json' });
        res.end(response ?? '');
      }
    })().catch((error: Error) => res.destroy(error));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture address');
  const runtime = await createRuntime({
    servers: [
      {
        name: 'fixture',
        protocolVersion: 'auto',
        command: { kind: 'http', url: new URL(`http://127.0.0.1:${address.port}/mcp`) },
      },
    ],
  });
  try {
    await runtime.listTools('fixture');
    expect(methods).toContain('initialize');
    expect(methods).toContain('tools/list');
  } finally {
    await runtime.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([400, 404])('rejects rounded version-negotiation codes without RPC envelopes at HTTP %i', async (status) => {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      methods.push(JSON.parse(body).method);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{"error":{"code":-32022.0000000000001,"data":{"supported":["2026-07-28"]}}}');
    })().catch((error: Error) => res.destroy(error));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture address');
  const runtime = await createRuntime({
    servers: [
      {
        name: 'fixture',
        protocolVersion: 'auto',
        command: { kind: 'http', url: new URL(`http://127.0.0.1:${address.port}/mcp`) },
      },
    ],
  });
  try {
    await expect(runtime.listTools('fixture')).rejects.toThrow('Unsupported numeric precision');
    expect(methods).toEqual(['server/discover']);
  } finally {
    await runtime.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each((['auto', '2026-07-28'] as const).flatMap((mode) => [200, 400, 404].map((status) => ({ mode, status }))))(
  'reports discovery precision failure without fallback in $mode mode at HTTP $status',
  async ({ mode, status }) => {
    const methods: string[] = [];
    const server = createServer((req, res) => {
      void (async () => {
        let body = '';
        for await (const chunk of req) body += String(chunk);
        const request = JSON.parse(body);
        methods.push(request.method);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(
          status === 200
            ? `{"jsonrpc":"2.0","id":${JSON.stringify(request.id)},"result":{"invalid":${digits}}}`
            : `{"jsonrpc":"2.0","id":${JSON.stringify(request.id)},"error":{"code":-32601,"message":"Method not found","data":{"id":${digits}}}}`
        );
      })().catch((error: Error) => res.destroy(error));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture address');
    const runtime = await createRuntime({
      servers: [
        {
          name: 'fixture',
          protocolVersion: mode,
          command: { kind: 'http', url: new URL(`http://127.0.0.1:${address.port}/mcp`) },
        },
      ],
    });
    try {
      await expect(runtime.listTools('fixture')).rejects.toThrow('Unsupported numeric precision');
      expect(methods).toEqual(['server/discover']);
    } finally {
      await runtime.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

describe.each(['json', 'streamable-sse', 'legacy-sse', 'stdio'] as const)('numeric precision over %s', (transport) => {
  it('rejects numeric results and keeps string and raw-text controls exact', async () => {
    let events: ServerResponse | undefined;
    const server = createServer((req, res) => {
      if (req.method === 'GET' && transport === 'legacy-sse') {
        events = res;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: endpoint\ndata: /messages\n\n');
        return;
      }
      if (req.method === 'POST' && req.url === '/mcp' && transport === 'legacy-sse') {
        res.writeHead(405).end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      void (async () => {
        let body = '';
        for await (const chunk of req) body += String(chunk);
        const wire = responseFor(JSON.parse(body));
        if (!wire) {
          res.writeHead(202).end();
          return;
        }
        if (transport === 'legacy-sse') {
          events!.write(`event: message\ndata: ${wire}\n\n`);
          res.writeHead(202).end();
        } else if (transport === 'streamable-sse') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`event: message\ndata: ${wire}\n\n`);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(wire);
        }
      })().catch((error: Error) => res.destroy(error));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture address');
    const runtime = await createRuntime({
      servers: [
        {
          name: 'fixture',
          protocolVersion: 'legacy',
          command:
            transport === 'stdio'
              ? {
                  kind: 'stdio',
                  command: process.execPath,
                  cwd: process.cwd(),
                  args: [fileURLToPath(new URL('./fixtures/precision-rpc.mjs', import.meta.url))],
                }
              : { kind: 'http', url: new URL(`http://127.0.0.1:${address.port}/mcp`) },
        },
      ],
    });
    try {
      const call = (args: Record<string, unknown>) => runtime.callTool('fixture', 'read', { args, timeoutMs: 5000 });
      let serializations = 0;
      await call({
        string: true,
        custom: {
          toJSON: () => {
            serializations++;
            return 1;
          },
        },
      });
      expect(serializations).toBe(1);
      await expect(call({})).rejects.toThrow('Unsupported numeric precision');
      for (const text of [false, true]) {
        const exact = createCallResult(await call({ text, string: true }));
        expect(exact.json()).toEqual({ project_id: digits });
      }
      const text = createCallResult(await call({ text: true }));
      expect(text.text()).toBe(`{"project_id":${digits}}`);
      expect(() => text.json()).toThrow('Unsupported numeric precision');
      await expect(call({ value: Number.MAX_SAFE_INTEGER + 1 } as unknown as Record<string, boolean>)).rejects.toThrow(
        'Unsupported numeric precision'
      );
    } finally {
      await runtime.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});
