import {
  type Client,
  type FetchLike,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { ServerDefinition } from '../config.js';
import { analyzeConnectionError } from '../error-classifier.js';
import type { Logger } from '../logging.js';
import { createOAuthSession, type OAuthSession } from '../oauth.js';
import { materializeHeaders, resolveNativeHeaders, withoutAuthorization } from '../runtime-header-utils.js';
import { isUnauthorizedError, maybeEnableOAuth } from '../runtime-oauth-support.js';
import { closeTransportAndWait } from '../runtime-process-utils.js';
import { isStandaloneSseRequest, nodeHttp1Fetch, sseIsolatedFetch } from './node-http-fetch.js';
import {
  connectWithAuth,
  isOAuthFlowError,
  isPostAuthConnectError,
  type ConnectWithAuthOptions,
  type OAuthCapableTransport,
  OAuthTimeoutError,
} from './oauth.js';
import type { ClientContext, CreateClientContextOptions, WrapRecordTransport } from './transport-types.js';

interface ResolvedHttpTransportOptions {
  requestInit?: RequestInit;
  authProvider?: OAuthSession['provider'];
  fetch?: typeof nodeHttp1Fetch;
  standaloneSseStarted: Promise<void>;
}

type HttpClientContextAttempt =
  | { context: ClientContext; nextDefinition?: undefined }
  | { context?: undefined; nextDefinition: ServerDefinition };

export interface HttpClientFactory {
  create(definition: ServerDefinition): Client;
  createLegacy(definition: ServerDefinition): Client;
}

function extractTransportStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  for (const candidate of [record.code, record.status, record.statusCode]) {
    if (typeof candidate === 'number') return candidate;
    if (typeof candidate === 'string') {
      const parsed = Number.parseInt(candidate, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function isLegacySseTransportMismatch(error: unknown): boolean {
  if (error instanceof SdkHttpError) return error.status === 404 || error.status === 405;
  const directStatusCode = extractTransportStatusCode(error);
  if (directStatusCode === 404 || directStatusCode === 405) return true;
  const issue = analyzeConnectionError(error);
  return issue.kind === 'http' && (issue.statusCode === 404 || issue.statusCode === 405);
}

const NODE_HTTP1_FETCH_HOSTS: ReadonlySet<string> = new Set(['api.sunsama.com']);
const STANDALONE_SSE_START_GRACE_MS = 250;

function resolveHttpFetchOverride(definition: ServerDefinition): typeof nodeHttp1Fetch | undefined {
  if (definition.command.kind !== 'http' || definition.httpFetch === 'default') return undefined;
  if (definition.httpFetch === 'node-http1') return nodeHttp1Fetch;
  if (NODE_HTTP1_FETCH_HOSTS.has(definition.command.url.hostname.toLowerCase())) return nodeHttp1Fetch;
  if ('bun' in process.versions) return undefined;
  return sseIsolatedFetch;
}

function createHttpTransportOptions(
  definition: ServerDefinition,
  shouldEstablishOAuth: boolean
): ResolvedHttpTransportOptions {
  const resolvedHeaders = materializeHeaders(definition);
  const effectiveHeaders = shouldEstablishOAuth ? withoutAuthorization(resolvedHeaders) : resolvedHeaders;
  const allNativeHeaders = resolveNativeHeaders(definition);
  const nativeHeaders = (shouldEstablishOAuth ? withoutAuthorization(allNativeHeaders) : allNativeHeaders) ?? {};
  const hasNativeHeaders = Object.keys(nativeHeaders).length > 0;
  const sharedHeaders: Record<string, string> = {};
  const mcpHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(effectiveHeaders ?? {})) {
    // An inherited text/event-stream Accept would make OAuth metadata requests look like MCP streams.
    const mcpOnly = Object.hasOwn(nativeHeaders, name) || (hasNativeHeaders && name.toLowerCase() === 'accept');
    (mcpOnly ? mcpHeaders : sharedHeaders)[name] = value;
  }
  const trackedFetch = trackStandaloneSseFetch(
    addHeadersToMcpRequests(mcpHeaders, resolveHttpFetchOverride(definition))
  );
  return {
    requestInit: Object.keys(sharedHeaders).length ? { headers: sharedHeaders } : undefined,
    fetch: trackedFetch.fetch,
    standaloneSseStarted: trackedFetch.started,
  };
}

function splitMediaTypes(accept: string): string[] {
  return accept
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((type) => type.trim())
    .filter(Boolean);
}

function isMcpRequest(init: RequestInit): boolean {
  if (init.method === 'DELETE' || isStandaloneSseRequest(init)) return true;
  return init.method === 'POST' && typeof init.body === 'string' && init.body.includes('"jsonrpc":');
}

// The SDK merges requestInit into OAuth requests too, so headers meant only for the MCP server are added here.
function addHeadersToMcpRequests(
  added: Record<string, string>,
  fetchOverride: FetchLike | undefined
): FetchLike | undefined {
  if (Object.keys(added).length === 0) return fetchOverride;
  const baseFetch: FetchLike = fetchOverride ?? ((input, init) => fetch(input, init));
  return (input, init = {}) => {
    if (!isMcpRequest(init)) return baseFetch(input, init);
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(added)) {
      if (name.toLowerCase() === 'accept') {
        const configured = new Set(splitMediaTypes(value.toLowerCase()));
        const required = splitMediaTypes(headers.get(name) ?? '').filter((type) => !configured.has(type.toLowerCase()));
        headers.set(name, [value, ...required].join(', '));
      } else if (!headers.has(name)) {
        headers.set(name, value);
      }
    }
    return baseFetch(input, { ...init, headers });
  };
}

function trackStandaloneSseFetch(fetchOverride: FetchLike | undefined): {
  fetch: FetchLike;
  started: Promise<void>;
} {
  const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
  const baseFetch: FetchLike = fetchOverride ?? ((input, init) => fetch(input, init));
  return {
    started,
    fetch: async (input, init = {}) => {
      const standalone = isStandaloneSseRequest(init);
      try {
        return await baseFetch(input, init);
      } finally {
        if (standalone) markStarted();
      }
    },
  };
}

function waitForStandaloneSseStart(started: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, STANDALONE_SSE_START_GRACE_MS);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
    void started.then(finish);
  });
}

async function closeOAuthSession(oauthSession?: OAuthSession): Promise<void> {
  await oauthSession?.close().catch(() => {});
}

function shouldAbortSseFallback(error: unknown): boolean {
  // After a completed Streamable auth challenge: only fall back on 404/405
  // transport-mismatch signals (legacy SSE servers), not on other post-auth faults.
  if (isPostAuthConnectError(error)) return !isLegacySseTransportMismatch(error);
  if (isOAuthFlowError(error) || error instanceof OAuthTimeoutError) return true;
  // 401/auth still needs the promote + SSE paths below; do not short-circuit them.
  if (isUnauthorizedError(error)) return false;
  // Ordinary path: only attempt SSE when primary failure looks like a legacy-SSE
  // transport mismatch. Generic network errors on streamable-HTTP-only servers
  // must not fall through to a GET that 405s and masks the real cause (#310).
  return !isLegacySseTransportMismatch(error);
}

function isEraNegotiationFailure(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === SdkErrorCode.EraNegotiationFailed;
}

function maybePromoteHttpDefinition(
  definition: ServerDefinition,
  logger: Logger,
  options: CreateClientContextOptions
): ServerDefinition | undefined {
  if (options.maxOAuthAttempts === 0 || options.disableOAuth === true) return undefined;
  return maybeEnableOAuth(definition, logger);
}

async function connectHttpTransport(
  client: Client,
  transport: OAuthCapableTransport,
  oauthSession: OAuthSession | undefined,
  logger: Logger,
  connectOptions: ConnectWithAuthOptions
): Promise<OAuthCapableTransport> {
  try {
    return await connectWithAuth(client, transport, oauthSession, logger, connectOptions);
  } catch (error) {
    if (!connectOptions.signal?.aborted) {
      await closeTransportAndWait(logger, transport, { throwOnCloseError: true, requireRetirement: true });
    }
    throw error;
  }
}

export async function createHttpClientContext(
  definition: ServerDefinition,
  logger: Logger,
  options: CreateClientContextOptions,
  wrapRecordTransport: WrapRecordTransport,
  clientFactory: HttpClientFactory
): Promise<ClientContext> {
  let activeDefinition = definition;
  while (true) {
    const attempt = await attemptHttpClientContext(
      clientFactory.create(activeDefinition),
      activeDefinition,
      logger,
      options,
      wrapRecordTransport,
      clientFactory
    );
    if (!attempt.nextDefinition) return attempt.context;
    activeDefinition = attempt.nextDefinition;
    options.onDefinitionPromoted?.(activeDefinition);
  }
}

async function attemptHttpClientContext(
  client: Client,
  activeDefinition: ServerDefinition,
  logger: Logger,
  options: CreateClientContextOptions,
  wrapRecordTransport: WrapRecordTransport,
  clientFactory: HttpClientFactory
): Promise<HttpClientContextAttempt> {
  const command = activeDefinition.command;
  if (command.kind !== 'http')
    throw new Error(`Server '${activeDefinition.name}' is not configured for HTTP transport.`);
  let oauthSession: OAuthSession | undefined;
  const shouldEstablishOAuth =
    activeDefinition.auth === 'oauth' && options.maxOAuthAttempts !== 0 && options.disableOAuth !== true;
  const transportOptions = createHttpTransportOptions(activeDefinition, shouldEstablishOAuth);
  if (shouldEstablishOAuth) {
    oauthSession = await createOAuthSession(activeDefinition, logger, options.oauthSessionOptions);
    transportOptions.authProvider = oauthSession.provider;
  }
  const connect = async (target: Client, createTransport: () => OAuthCapableTransport): Promise<ClientContext> => {
    const transport = await connectHttpTransport(target, createTransport(), oauthSession, logger, {
      serverName: activeDefinition.name,
      serverUrl: command.url,
      maxAttempts: options.maxOAuthAttempts,
      oauthTimeoutMs: options.oauthTimeoutMs,
      signal: options.signal,
      recreateTransport: async () => createTransport(),
    });
    return { client: target, transport, definition: activeDefinition, oauthSession };
  };
  try {
    const context = await connect(client, () =>
      wrapRecordTransport(new StreamableHTTPClientTransport(command.url, transportOptions), activeDefinition, options)
    );
    // The SDK starts the legacy receive channel asynchronously. Bound the wait for GET headers.
    if (typeof client.getProtocolEra === 'function' && client.getProtocolEra() === 'legacy') {
      await waitForStandaloneSseStart(transportOptions.standaloneSseStarted, options.signal);
    }
    return { context };
  } catch (primaryError) {
    if (options.signal?.aborted || isEraNegotiationFailure(primaryError) || shouldAbortSseFallback(primaryError)) {
      await closeOAuthSession(oauthSession);
      throw primaryError;
    }
    if (isUnauthorizedError(primaryError)) {
      await closeOAuthSession(oauthSession);
      const promoted = maybePromoteHttpDefinition(activeDefinition, logger, options);
      if (promoted) return { nextDefinition: promoted };
      if (activeDefinition.auth) throw primaryError;
      oauthSession = undefined;
    }
    if (primaryError instanceof Error) {
      logger.info(`Falling back to SSE transport for '${activeDefinition.name}': ${primaryError.message}`);
    }
    const legacy = clientFactory.createLegacy(activeDefinition);
    try {
      const context = await connect(legacy, () =>
        wrapRecordTransport(new SSEClientTransport(command.url, transportOptions), activeDefinition, options)
      );
      return { context };
    } catch (sseError) {
      await closeOAuthSession(oauthSession);
      if (sseError instanceof OAuthTimeoutError) throw sseError;
      if (isUnauthorizedError(sseError)) {
        const promoted = maybePromoteHttpDefinition(activeDefinition, logger, options);
        if (promoted) return { nextDefinition: promoted };
        throw sseError;
      }
      // An absent legacy endpoint must not hide the primary access denial (#547).
      if (isUnauthorizedError(primaryError) && isLegacySseTransportMismatch(sseError)) throw primaryError;
      throw sseError;
    }
  }
}
export const __test = {
  waitForStandaloneSseStart,
};
