import { SdkHttpError } from '@modelcontextprotocol/client';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createClientContext } from '../src/runtime/transport.js';
import { clientInfo, createLogger, stubHttpDefinition } from './helpers/runtime-test-helpers.js';

describe('HTTP denial through the real SDK', () => {
  it.each([
    ['auto', 404],
    ['auto', 405],
    ['legacy', 404],
    ['legacy', 405],
  ] as const)('preserves POST 403 after %s negotiation and SSE GET %s', async (protocolVersion, sseStatus) => {
    const methods: string[] = [];
    const server = createServer((request, response) => {
      methods.push(request.method ?? '');
      request.resume();
      response.writeHead(request.method === 'POST' ? 403 : sseStatus, { 'content-type': 'text/plain' });
      response.end(request.method === 'POST' ? 'Synthetic access denial' : 'No legacy endpoint');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback address');
      const definition = {
        ...stubHttpDefinition(`http://127.0.0.1:${address.port}/mcp`),
        protocolVersion,
      };
      await expect(
        createClientContext(definition, createLogger(), clientInfo, { disableOAuth: true })
      ).rejects.toMatchObject({ constructor: SdkHttpError, status: 403 });
      expect(methods).toContain('POST');
      expect(methods).toContain('GET');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
});
