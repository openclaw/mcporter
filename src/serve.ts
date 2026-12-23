import http from 'node:http';
import { isIPv4 } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { domainToASCII } from 'node:url';
import {
  createMcpHandler,
  McpServer,
  ProtocolError as McpError,
  ProtocolErrorCode as ErrorCode,
  type CallToolResult,
  type ListToolsResult,
  type ServerCapabilities,
  type Tool,
} from '@modelcontextprotocol/server';
import { serveStdio as serveMcpStdio } from '@modelcontextprotocol/server/stdio';
import { CliUsageError } from './cli/errors.js';
import type { ServerDefinition } from './config.js';
import { isKeepAliveServer } from './lifecycle.js';
import type { Runtime } from './runtime.js';
import { MCPORTER_VERSION } from './version.js';

export interface ServeOptions {
  readonly runtime: Pick<Runtime, 'listTools' | 'callTool'>;
  readonly definitions: readonly ServerDefinition[];
  readonly servers?: readonly string[];
  readonly bare?: boolean;
}

export interface ServeStdioOptions extends ServeOptions {}

export interface ServeHttpOptions extends ServeOptions {
  readonly port: number;
  readonly host?: string;
  readonly allowedHosts?: readonly string[];
}

interface ServedServer {
  readonly name: string;
  readonly definition: ServerDefinition;
}

interface RuntimeToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
}

const TOOL_SEPARATOR = '__';
const DEFAULT_OBJECT_SCHEMA = { type: 'object' } as const;
export const DEFAULT_SERVE_HTTP_HOST = '127.0.0.1';

export async function serveStdio(options: ServeStdioOptions): Promise<void> {
  const handle = serveMcpStdio(() => createBridgeServer(options), {
    onerror: (error) => console.error(error),
  });
  await new Promise<void>((resolve, reject) => {
    process.stdin.once('end', () => {
      void handle.close().then(resolve, reject);
    });
    process.stdin.once('error', reject);
  });
}

export async function serveHttp(options: ServeHttpOptions): Promise<http.Server> {
  const host = options.host ?? DEFAULT_SERVE_HTTP_HOST;
  const bindName = domainToASCII(host);
  const allowedHosts = new Set(options.allowedHosts?.map(normalizeAllowedHost));
  const handlers = new Map<string, ReturnType<typeof createMcpHandler>>();
  let closing = false;
  const handlerFor = (key: string, bridgeOptions: ServeOptions) => {
    const existing = handlers.get(key);
    if (existing) return existing;
    const handler = createMcpHandler(() => createBridgeServer(bridgeOptions));
    handlers.set(key, handler);
    return handler;
  };

  const httpServer = http.createServer((request, response) => {
    if (closing) {
      response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('Server is shutting down');
      return;
    }
    const url = bridgeRequestUrl(request, bindName, allowedHosts);
    if (!(url instanceof URL)) {
      if (url) console.error(url);
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end(url ?? 'Forbidden');
      return;
    }
    let bridgeOptions: ServeOptions;
    let handlerKey: string;
    if (url.pathname === '/mcp') {
      bridgeOptions = options;
      handlerKey = 'all';
    } else if (url.pathname.startsWith('/mcp/')) {
      let only: string;
      try {
        only = decodeURIComponent(url.pathname.slice('/mcp/'.length));
      } catch {
        response.writeHead(400).end('Bad request');
        return;
      }
      const known = selectServedServers(options.definitions, options.servers).some((served) => served.name === only);
      if (!known) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(`Unknown server '${only}'`);
        return;
      }
      bridgeOptions = { ...options, servers: [only], bare: true };
      handlerKey = `server:${only}`;
    } else {
      response.writeHead(404).end('Not found');
      return;
    }
    const handler = handlerFor(handlerKey, bridgeOptions);
    void handleNodeRequest(handler, request, response, url).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      }
      response.end(message);
    });
  });
  httpServer.once('close', () => {
    for (const handler of handlers.values()) void handler.close().catch(() => {});
  });
  const originalClose = httpServer.close.bind(httpServer);
  let shutdownPromise: Promise<void> | undefined;
  httpServer.close = ((callback?: (error?: Error) => void) => {
    closing = true;
    if (!shutdownPromise) {
      const handlersClosed = Promise.allSettled([...handlers.values()].map((handler) => handler.close()));
      const httpClosed = new Promise<void>((resolve, reject) => {
        originalClose((error) => (error ? reject(error) : resolve()));
      });
      shutdownPromise = handlersClosed
        .then(() => {
          httpServer.closeAllConnections?.();
          return httpClosed;
        })
        .then(() => {});
    }
    void shutdownPromise.then(
      () => callback?.(),
      (error: unknown) => callback?.(error instanceof Error ? error : new Error(String(error)))
    );
    return httpServer;
  }) as typeof httpServer.close;

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  return httpServer;
}

function parseAuthority(value: string, scheme = 'http'): URL | undefined {
  const match = /^(\[[a-f\d:.]+\]|[a-z\d_][a-z\d_.-]*)(?::\d+)?$/i.exec(value);
  if (!match?.[1]) return undefined;
  const url = URL.parse(`${scheme}://${value}`);
  if (!url || (isIPv4(url.hostname) && !isIPv4(match[1]))) return undefined;
  return url;
}

function authorityWithPort(url: URL): string {
  return `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`;
}

export function normalizeAllowedHost(value: string): string {
  const named = /^([^:/?#@\\%\s]+)(:\d+)?$/u.exec(value);
  const url = parseAuthority(named?.[1] ? domainToASCII(named[1]) + (named[2] ?? '') : value);
  if (!url) {
    throw new CliUsageError("Flag '--allow-host' requires a host name with an optional port, without a scheme.");
  }
  return /:\d+$/.test(value) ? authorityWithPort(url) : url.hostname;
}

function bridgeRequestUrl(
  request: http.IncomingMessage,
  bindName: string,
  allowedHosts: ReadonlySet<string>
): URL | string | undefined {
  const seen = new Set<string>();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i]?.toLowerCase();
    if (name !== 'host' && name !== 'origin') continue;
    if (seen.has(name)) return undefined;
    seen.add(name);
  }
  const allowed = (url: URL) => allowedHosts.has(url.hostname) || allowedHosts.has(authorityWithPort(url));
  const host = request.headers.host;
  const base = host && parseAuthority(host);
  if (!base) return undefined;
  const name = base.hostname;
  const direct = name === 'localhost' || isIPv4(name) || name.startsWith('[');
  const bound = name === bindName && Number(base.port || 80) === request.socket.localPort;
  if (!direct && !bound && !allowed(base)) {
    return `Refused Host '${host}'. To allow it, use --allow-host ${host}`;
  }
  if (request.headers.origin !== undefined) {
    const match = /^(https?):\/\/(.+)$/i.exec(request.headers.origin);
    const origin = match?.[2] && parseAuthority(match[2], match[1]);
    if (!origin) return undefined;
    if (origin.origin !== base.origin && !allowed(origin)) {
      return `Refused Origin '${origin.origin}'. To allow it, use --allow-host ${authorityWithPort(origin)}`;
    }
  }
  const url = URL.parse(request.url ?? '/', base);
  return url?.origin === base.origin && !url.username && !url.password ? url : undefined;
}

export function createBridgeServer(options: ServeOptions): McpServer {
  const servedServers = selectServedServers(options.definitions, options.servers);
  const [firstServed] = servedServers;
  if (!firstServed) {
    throw new Error('No keep-alive MCP servers are available to serve.');
  }
  const bare = options.bare === true;
  if (bare && servedServers.length !== 1) {
    throw new Error('Bare serve mode requires exactly one served server.');
  }

  const server = new McpServer(
    { name: 'mcporter-serve', version: MCPORTER_VERSION },
    {
      capabilities: {
        tools: {},
      } satisfies ServerCapabilities,
      instructions: bare
        ? `MCPorter bridge exposing the '${firstServed.name}' server.`
        : 'MCPorter bridge exposing daemon-managed MCP servers. Tool names are namespaced as server__tool.',
    }
  );
  const advertisedOutputSchemas = new Map<string, Tool['outputSchema']>();
  const listRuntimeTools = (serverName: string) =>
    options.runtime.listTools(serverName, {
      includeSchema: true,
      autoAuthorize: true,
    }) as Promise<RuntimeToolDefinition[]>;

  server.server.setRequestHandler('tools/list', async () => {
    const tools: Tool[] = [];
    const failures: unknown[] = [];
    for (const served of servedServers) {
      let listed: RuntimeToolDefinition[];
      try {
        listed = await listRuntimeTools(served.name);
      } catch (error) {
        // One unavailable server (e.g. it still needs OAuth) must not hide the
        // tools of every other server on the bridge. Rethrow below only when
        // nothing could be listed, so a single-server bridge still surfaces it.
        failures.push(error);
        console.warn(`[mcporter] serve: skipping tools from '${served.name}': ${describeError(error)}`);
        continue;
      }

      for (const tool of listed) {
        const name = bare ? tool.name : encodeToolName(served.name, tool.name);
        const outputSchema = normalizeOutputSchema(tool.outputSchema);
        if (outputSchema) advertisedOutputSchemas.set(name, outputSchema);
        else advertisedOutputSchemas.delete(name);
        tools.push({
          name,
          description: bare ? tool.description : describeTool(served.name, tool.description),
          inputSchema: normalizeInputSchema(tool.inputSchema),
          outputSchema,
        });
      }
    }
    if (failures.length === servedServers.length) {
      throw failures[0];
    }
    return { tools } satisfies ListToolsResult;
  });

  server.server.setRequestHandler('tools/call', async (request) => {
    const target = bare
      ? { server: firstServed.name, tool: request.params.name }
      : decodeToolName(request.params.name, servedServers);
    if (!target) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown bridged tool '${request.params.name}'.`);
    }
    const result = (await options.runtime.callTool(target.server, target.tool, {
      args: request.params.arguments,
    })) as CallToolResult;
    let outputSchema = advertisedOutputSchemas.get(request.params.name);
    if (!outputSchema) {
      const tools = await listRuntimeTools(target.server).catch((error: unknown) => {
        if (result.structuredContent !== undefined) throw error;
        return [];
      });
      const definition = tools.find((tool) => tool.name === target.tool);
      outputSchema = normalizeOutputSchema(definition?.outputSchema);
      if (outputSchema) advertisedOutputSchemas.set(request.params.name, outputSchema);
    }
    return server.server.projectCallToolResult(result, outputSchema);
  });

  return server;
}

async function handleNodeRequest(
  handler: ReturnType<typeof createMcpHandler>,
  request: http.IncomingMessage,
  response: http.ServerResponse,
  url: URL
): Promise<void> {
  const webRequest = toWebRequest(request, url);
  const webResponse = await handler.fetch(webRequest);
  response.statusCode = webResponse.status;
  if (webResponse.statusText) response.statusMessage = webResponse.statusText;
  webResponse.headers.forEach((value, name) => response.setHeader(name, value));
  if (!webResponse.body) {
    response.end();
    return;
  }
  const body = Readable.fromWeb(webResponse.body as never);
  await pipeHttpResponseBody(body, response);
}

/**
 * Pipe an MCP response body into a Node HTTP response with bidirectional
 * error cleanup. Client abort must destroy the body; body failure must
 * destroy the response. Bare `body.pipe(response)` only handles one direction.
 */
export async function pipeHttpResponseBody(body: Readable, response: http.ServerResponse): Promise<void> {
  try {
    await pipeline(body, response);
  } catch {
    // pipeline owns teardown for both streams; disconnects and body failures
    // are terminal for this response and should not become a second 500 write.
  }
}

function toWebRequest(request: http.IncomingMessage, url: URL): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  const method = request.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (hasBody) {
    init.body = Readable.toWeb(request) as unknown as BodyInit;
    init.duplex = 'half';
  }
  return new Request(url, init);
}

export function selectServedServers(
  definitions: readonly ServerDefinition[],
  requested?: readonly string[]
): ServedServer[] {
  const keepAlive = definitions.filter(isKeepAliveServer);
  if (!requested || requested.length === 0) {
    return keepAlive.map((definition) => ({ name: definition.name, definition }));
  }

  const byName = new Map(keepAlive.map((definition) => [definition.name, definition]));
  return requested.map((name) => {
    const definition = byName.get(name);
    if (!definition) {
      throw new Error(`Server '${name}' is not configured for keep-alive and cannot be served by the daemon bridge.`);
    }
    return { name, definition };
  });
}

export function encodeToolName(server: string, tool: string): string {
  return `${encodeToolNamePart(server, { escapeTrailingUnderscore: true })}${TOOL_SEPARATOR}${encodeToolNamePart(tool, { escapeLeadingUnderscore: true })}`;
}

export function decodeToolName(
  name: string,
  servedServers: readonly Pick<ServedServer, 'name'>[]
): { server: string; tool: string } | undefined {
  const candidates = servedServers
    .map((served) => ({
      name: served.name,
      prefix: `${encodeToolNamePart(served.name, { escapeTrailingUnderscore: true })}${TOOL_SEPARATOR}`,
    }))
    .toSorted((first, second) => second.prefix.length - first.prefix.length);

  for (const candidate of candidates) {
    if (!name.startsWith(candidate.prefix)) {
      continue;
    }
    const tool = decodeToolNamePart(name.slice(candidate.prefix.length));
    if (tool.length === 0) {
      return undefined;
    }
    return { server: candidate.name, tool };
  }
  return undefined;
}

function encodeToolNamePart(
  value: string,
  options: { escapeLeadingUnderscore?: boolean; escapeTrailingUnderscore?: boolean } = {}
): string {
  let encoded = value.replaceAll('%', '%25').replaceAll(TOOL_SEPARATOR, '%5F%5F');
  if (options.escapeLeadingUnderscore && encoded.startsWith('_')) {
    encoded = `%5F${encoded.slice(1)}`;
  }
  if (options.escapeTrailingUnderscore && encoded.endsWith('_')) {
    encoded = `${encoded.slice(0, -1)}%5F`;
  }
  return encoded;
}

function decodeToolNamePart(value: string): string {
  return value.replaceAll('%5F', '_').replaceAll('%25', '%');
}

function describeTool(server: string, description: string | undefined): string | undefined {
  if (!description) {
    return `Tool from MCPorter server '${server}'.`;
  }
  return `[${server}] ${description}`;
}

function normalizeInputSchema(schema: unknown): Tool['inputSchema'] {
  if (isObjectSchema(schema)) {
    return schema;
  }
  return DEFAULT_OBJECT_SCHEMA;
}

function normalizeOutputSchema(schema: unknown): Tool['outputSchema'] {
  return isSchemaRecord(schema) ? (schema as Tool['outputSchema']) : undefined;
}

function isObjectSchema(schema: unknown): schema is Tool['inputSchema'] {
  if (!isSchemaRecord(schema)) return false;
  return (schema as { type?: unknown }).type === 'object';
}

function isSchemaRecord(schema: unknown): schema is Record<string, unknown> {
  return !!schema && typeof schema === 'object' && !Array.isArray(schema);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
