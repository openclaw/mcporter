import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** Synthetic OAuth discovery/DCR server; no provider accounts or browser required. */
export async function startOAuthFixture(
  options: {
    redirectUris?: (requested: string[]) => string[];
    scopes?: string[];
    challengeScope?: string;
    acceptAuthenticatedMcp?: boolean;
    separateIssuer?: boolean;
    omitResourceMetadata?: boolean;
  } = {}
) {
  let origin = '';
  let issuer = '';
  const requests: { path: string; headers: http.IncomingHttpHeaders }[] = [];
  const registrations: Record<string, unknown>[] = [];
  const tokenRequests: URLSearchParams[] = [];
  const handler: http.RequestListener = async (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    requests.push({ path: url.pathname, headers: request.headers });
    const json = (body: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === '/mcp') {
      if (options.acceptAuthenticatedMcp && request.headers.authorization === 'Bearer synthetic-access-token') {
        if (request.method !== 'POST') {
          response.writeHead(405).end();
          return;
        }
        const message = JSON.parse(await readBody(request)) as {
          id?: string | number;
          method: string;
          params?: { protocolVersion?: string };
        };
        if (message.id === undefined) {
          response.writeHead(202).end();
        } else {
          json({
            jsonrpc: '2.0',
            id: message.id,
            result:
              message.method === 'initialize'
                ? {
                    protocolVersion: message.params?.protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: 'synthetic-oauth', version: '1' },
                  }
                : { tools: [] },
          });
        }
        return;
      }
      response.setHeader(
        'www-authenticate',
        `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"${options.challengeScope ? `, scope="${options.challengeScope}"` : ''}`
      );
      json({ error: 'unauthorized' }, 401);
    } else if (!options.omitResourceMetadata && url.pathname.includes('.well-known/oauth-protected-resource')) {
      json({ resource: `${origin}/mcp`, authorization_servers: [issuer], scopes_supported: options.scopes });
    } else if (url.pathname.includes('.well-known/oauth-authorization-server')) {
      json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: options.scopes,
      });
    } else if (url.pathname === '/register' && request.method === 'POST') {
      const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
      registrations.push(body);
      json(
        {
          ...body,
          client_id: `synthetic-client-${registrations.length}`,
          redirect_uris: options.redirectUris?.(body.redirect_uris as string[]) ?? body.redirect_uris,
        },
        201
      );
    } else if (
      url.pathname === '/token' &&
      request.method === 'POST' &&
      request.headers['content-type'] === 'application/x-www-form-urlencoded'
    ) {
      tokenRequests.push(new URLSearchParams(await readBody(request)));
      json({ access_token: 'synthetic-access-token', token_type: 'Bearer', expires_in: 3600 });
    } else {
      json({ error: 'not_found' }, 404);
    }
  };
  const servers = [http.createServer(handler)];
  if (options.separateIssuer) servers.push(http.createServer(handler));
  const origins = await Promise.all(servers.map(listen));
  origin = origins[0]!;
  issuer = origins.at(-1)!;
  return {
    serverUrl: `${origin}/mcp`,
    requests,
    registrations,
    tokenRequests,
    close: async () => {
      for (const server of servers) server.closeAllConnections();
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    },
  };
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}
