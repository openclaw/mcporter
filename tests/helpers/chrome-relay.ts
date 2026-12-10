import { resolveChromeDevtoolsRelayRuntimeIdentity } from '../../src/chrome-devtools-relay.js';
import { privateFixtureDirectory } from './private-directory.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { ServerDefinition } from '../../src/config.js';
import { createBrowserRelayProof, deriveBrowserRelayKeyId } from '../../src/browser-relay-auth-v2.js';
export async function relayIdentityHash(...args: Parameters<typeof resolveChromeDevtoolsRelayRuntimeIdentity>) {
  return (await resolveChromeDevtoolsRelayRuntimeIdentity(...args)).hash;
}
const STABLE_RELAY_TOKEN = 'a'.repeat(64);
export async function createRelayFixture(version: 2 | 3 = 2): Promise<{
  directory: string;
  definition: ServerDefinition;
  readonly activeConnections: number;
  serve(version: 2 | 3): string;
  disconnectCdp(): Promise<void>;
  close(): Promise<void>;
}> {
  const directory = await privateFixtureDirectory('mcporter-runtime-relay-');
  await fs.writeFile(path.join(directory, 'browser-extension-relay.secret'), STABLE_RELAY_TOKEN, { mode: 0o600 });
  const key = Buffer.from(STABLE_RELAY_TOKEN, 'hex');
  let relayPort = 0;
  const protocol = () =>
    version === 3 ? { version: 3 as const, audience: `relay:${relayPort}` } : { version: 2 as const };
  const states = new WeakMap<net.Socket, ReturnType<typeof createChallengeFields>>();
  const relaySockets = new Set<net.Socket>();
  const cdpSockets = new Set<net.Socket>();
  const server = http.createServer(async (request, response) => {
    const socket = request.socket;
    if (request.url === `/_openclaw/relay/auth/v${version}/challenge`) {
      const body = await readRequestJson(request);
      const fields = createChallengeFields(String(body.keyId), String(body.clientNonce), body.flow === 'json-list');
      states.set(socket, fields);
      writeResponseJson(response, {
        type: 'auth.challenge',
        v: version,
        ...fields,
        ...(version === 3 ? { audience: `relay:${relayPort}` } : {}),
        serverProof: createBrowserRelayProof(key, 'server', fields, undefined, protocol()),
      });
      return;
    }
    if (request.url === `/_openclaw/relay/auth/v${version}/complete`) {
      const body = await readRequestJson(request);
      const fields = states.get(socket);
      if (!fields) {
        response.writeHead(412).end();
        return;
      }
      writeResponseJson(response, {
        type: 'auth.ok',
        v: version,
        sessionId: fields.sessionId,
        acceptProof: createBrowserRelayProof(key, 'accept', fields, String(body.clientProof), protocol()),
      });
      return;
    }
    if (request.url === '/json/version' && states.has(socket)) {
      writeResponseJson(response, { Browser: 'OpenClaw' });
      return;
    }
    if (request.url === '/json/list' && states.has(socket)) {
      const encoded = Buffer.from(JSON.stringify([{ id: 'target-1', url: 'about:blank' }]));
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': encoded.byteLength });
      response.end(encoded);
      return;
    }
    response.writeHead(404, { 'Content-Length': '0' }).end();
  });
  server.on('connection', (socket) => {
    relaySockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => {
      relaySockets.delete(socket);
      cdpSockets.delete(socket);
    });
  });
  server.on('upgrade', (request, socket) => {
    const relaySocket = socket as net.Socket;
    if (request.url !== '/cdp' || !states.has(relaySocket)) {
      relaySocket.destroy();
      return;
    }
    cdpSockets.add(relaySocket);
    const websocketKey = String(request.headers['sec-websocket-key'] ?? '');
    const accept = createHash('sha1').update(`${websocketKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    relaySocket.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    // Match a WebSocket server's EOF handling instead of retaining a half-open fixture socket.
    relaySocket.once('end', () => relaySocket.end());
    relaySocket.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  relayPort = (server.address() as net.AddressInfo).port;
  const metadata = () =>
    JSON.stringify({
      ...(version === 3 ? { schemaVersion: 1, owner: '1'.repeat(64), profile: 'chrome', minimumAuthVersion: 2 } : {}),
      browserUrl: `http://127.0.0.1:${relayPort}`,
      wsEndpoint: `ws://127.0.0.1:${relayPort}/cdp`,
      auth: {
        label: 'openclaw.browser-relay.auth',
        version,
        ...(version === 3 ? { audience: `relay:${relayPort}` } : {}),
        keyId: deriveBrowserRelayKeyId(key),
        challengeUrl: `http://127.0.0.1:${relayPort}/_openclaw/relay/auth/v${version}/challenge`,
        completeUrl: `http://127.0.0.1:${relayPort}/_openclaw/relay/auth/v${version}/complete`,
        role: 'cdp',
        transport: 'connection',
        method: 'SEQUENCE',
        resource: '/json/version -> /cdp',
        flow: 'cdp',
      },
    });
  return {
    directory,
    definition: {
      name: 'chrome-devtools',
      command: {
        kind: 'stdio',
        command: 'npx',
        args: ['-y', 'chrome-devtools-mcp@latest', '--autoConnect'],
        cwd: directory,
      },
      env: {
        OPENCLAW_OAUTH_DIR: directory,
        NODE_OPTIONS: '--trace-warnings',
        MCPORTER_CHROME_DEVTOOLS_RELAY_URL: `http://127.0.0.1:${relayPort}`,
        MCPORTER_CHROME_DEVTOOLS_RELAY_OWNER: 'maintained-relay-fixture',
        MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR: metadata(),
      },
    },
    serve(nextVersion) {
      version = nextVersion;
      return metadata();
    },
    get activeConnections() {
      return relaySockets.size;
    },
    async disconnectCdp() {
      const [socket, ...others] = cdpSockets;
      if (!socket || others.length) throw new Error('Expected exactly one owned CDP connection.');
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
        socket.destroy();
      });
    },
    async close() {
      for (const socket of relaySockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createChallengeFields(keyId: string, clientNonce: string, jsonList = false) {
  const now = Date.now();
  return {
    keyId,
    instanceId: Buffer.from('instance-id-0001').toString('base64url'),
    sessionId: Buffer.from('session-id-00001').toString('base64url'),
    clientNonce,
    serverNonce: Buffer.alloc(32, 0x42).toString('base64url'),
    issuedAtMs: now,
    expiresAtMs: now + 10_000,
    role: 'cdp',
    transport: 'connection',
    method: jsonList ? 'GET' : 'SEQUENCE',
    resource: jsonList ? '/json/list' : '/json/version -> /cdp',
    flow: jsonList ? 'json-list' : 'cdp',
  } as const;
}

async function readRequestJson(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function writeResponseJson(response: http.ServerResponse, body: Record<string, unknown>): void {
  const encoded = Buffer.from(JSON.stringify(body));
  response.writeHead(200, {
    'Content-Type': 'application/json',
    'Content-Length': encoded.byteLength,
    Connection: 'keep-alive',
  });
  response.end(encoded);
}
