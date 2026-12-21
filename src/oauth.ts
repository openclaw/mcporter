import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { URL } from 'node:url';
import type {
  FetchLike,
  OAuthClientInformationMixed,
  OAuthDiscoveryState,
  OAuthClientMetadata,
  OAuthClientProvider,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { validateClientMetadataUrl } from '@modelcontextprotocol/client';
import type { ServerDefinition } from './config.js';
import { OAuthRequestedScopeSchema } from './config-schema.js';
import { isFileLockTimeoutError } from './fs-json.js';
import { suppressBrowserLaunchFromEnv } from './oauth-browser-suppression.js';
import { buildStaticClientInformation } from './oauth-client-info.js';
import type { OAuthPersistence, OAuthPersistenceSnapshot } from './oauth-persistence.js';
import { buildOAuthPersistence } from './oauth-persistence.js';
import { withRefreshLock } from './oauth-refresh-lock.js';
import {
  sameOAuthClientGeneration,
  sameOAuthTokenGeneration,
  withOAuthClientGeneration,
} from './oauth-token-generation.js';
import { matchesFreshLoopbackRedirect } from './oauth-redirect-uri.js';
import {
  oauthAccessTokenNeedsRefresh,
  readCachedAccessTokenWithPersistence,
  reconcilePersistedTokens,
  withRefreshRequestTimeout,
} from './oauth-token-refresh.js';

const CALLBACK_HOST = '127.0.0.1';
const CALLBACK_PATH = '/callback';
// Mirrors DEFAULT_OAUTH_CODE_TIMEOUT_MS in src/runtime/oauth.ts: a pending interactive
// authorization older than this is treated as abandoned so a later request can prompt again.
const INTERACTIVE_AUTHORIZATION_TTL_MS = 300_000;

const oauthJsonFetch: FetchLike = (input, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('accept', 'application/json');
  return fetch(input, { ...init, headers });
};

export interface OAuthAuthorizationRequest {
  authorizationUrl: string;
  redirectUrl: string;
}

export interface OAuthAuthorizationResponse {
  code: string;
  iss?: string;
}

export interface OAuthSessionOptions {
  suppressBrowserLaunch?: boolean;
  onAuthorizationUrl?: (request: OAuthAuthorizationRequest) => void | Promise<void>;
}

interface OAuthUnauthorizedContext {
  readonly fetchFn: FetchLike;
  readonly presentedTokens?: Readonly<StoredOAuthTokens>;
}

type ContinueOAuthUnauthorized = (options?: { fetchFn?: FetchLike }) => Promise<void>;

// Thrown when a refresh was due but could not complete, so the only tokens left
// to hand the MCP SDK are expired ones that still carry a refresh token. The SDK
// would redeem those outside the refresh lock — the replay that revokes a
// rotating token family — so the connect fails and is retried instead.
export class OAuthRefreshUnavailableError extends Error {
  readonly serverName: string;
  constructor(serverName: string, options?: ErrorOptions) {
    super(
      `Could not refresh OAuth credentials for '${serverName}'. Another process may be refreshing them, ` +
        `or the token endpoint is unreachable. Retry shortly; run 'mcporter auth ${serverName}' if it persists.`,
      options
    );
    this.name = 'OAuthRefreshUnavailableError';
    this.serverName = serverName;
  }
}

// Thrown when interactive authorization is needed but browser launch is suppressed
// and no onAuthorizationUrl consumer exists (headless serve/daemon): callers get a
// prompt server-named failure instead of waiting out the authorization timeout.
export class BrowserLaunchSuppressedError extends Error {
  readonly serverName: string;
  constructor(serverName: string) {
    super(
      `Authorization required for '${serverName}' but browser launch is suppressed (MCPORTER_OAUTH_NO_BROWSER); run 'mcporter auth ${serverName} --no-browser' to authorize.`
    );
    this.name = 'BrowserLaunchSuppressedError';
    this.serverName = serverName;
  }
}

export class OAuthRedirectUriMismatchError extends Error {
  constructor(serverName: string) {
    super(`OAuth client registration for '${serverName}' used an obsolete redirect URI.`);
    this.name = 'OAuthRedirectUriMismatchError';
  }
}

type BrowserLauncher = (command: string, args: string[], options: SpawnOptions) => Pick<ChildProcess, 'on' | 'unref'>;
function openExternal(url: string, platform: NodeJS.Platform = process.platform, launch: BrowserLauncher = spawn) {
  // Pass the URL directly to FileProtocolHandler. cmd.exe would interpret query metacharacters.
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'rundll32' : 'xdg-open';
  const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  try {
    const child = launch(command, args, {
      stdio: 'ignore',
      detached: true,
      ...(platform === 'win32' ? { windowsHide: true } : {}),
    });
    // A missing browser helper can fail asynchronously. The caller also prints the URL.
    child.on('error', () => {});
    child.unref();
  } catch {
    // Spawn can also fail synchronously on a headless host.
  }
}

type AuthorizationDeferred = ReturnType<typeof Promise.withResolvers<OAuthAuthorizationResponse>>;

class PersistentOAuthClientProvider implements OAuthClientProvider {
  private readonly metadata: OAuthClientMetadata;
  private authorizationDeferred: AuthorizationDeferred | null = null;
  private authorizationRedirectStarted = false;
  // One interactive authorization transaction per provider: concurrent SDK auth() flows
  // (background GET reconnect + bridged POST both hitting 401) must not each open a
  // prompt, because only one persisted PKCE verifier can complete (issue #247).
  private authorizationStartedAt: number | undefined;
  private readonly pendingVerifiersByChallenge = new Map<string, string>();
  private freshClientRegistration?: StoredOAuthClientInformation;
  private server?: http.Server;

  private constructor(
    private readonly definition: ServerDefinition,
    private readonly persistence: OAuthPersistence,
    private readonly redirectUrlValue: URL,
    private readonly logger: OAuthLogger,
    private readonly usesDynamicPort: boolean,
    private readonly options: OAuthSessionOptions = {}
  ) {
    this.metadata = {
      client_name: definition.clientName ?? `mcporter (${definition.name})`,
      redirect_uris: [this.redirectUrlValue.toString()],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      // Leave scope to SDK discovery unless the operator supplied it.
      ...(definition.oauthScope !== undefined ? { scope: definition.oauthScope || undefined } : {}),
    };
  }

  static async create(
    definition: ServerDefinition,
    logger: OAuthLogger,
    options: OAuthSessionOptions = {}
  ): Promise<{
    provider: PersistentOAuthClientProvider;
    close: () => Promise<void>;
  }> {
    validateClientMetadataUrl(definition.oauthClientMetadataUrl);
    if (definition.oauthRequestedScope !== undefined) OAuthRequestedScopeSchema.parse(definition.oauthRequestedScope);
    const persistence = await buildOAuthPersistence(definition, logger);

    const server = http.createServer();
    const overrideRedirect = definition.oauthRedirectUrl ? new URL(definition.oauthRedirectUrl) : null;
    // A redirect that a proxy forwards to this machine names the proxy, so the callback server listens elsewhere.
    const callbackListen = definition.oauthCallbackListen ? parseCallbackListen(definition.oauthCallbackListen) : null;
    const listenHost = callbackListen?.host ?? overrideRedirect?.hostname ?? CALLBACK_HOST;
    const overridePort = overrideRedirect?.port ?? '';
    const usesDynamicPort = !callbackListen && (!overrideRedirect || overridePort === '' || overridePort === '0');
    const desiredPort = callbackListen
      ? callbackListen.port
      : usesDynamicPort
        ? undefined
        : Number.parseInt(overridePort, 10);
    const callbackPath =
      overrideRedirect?.pathname && overrideRedirect.pathname !== '/' ? overrideRedirect.pathname : CALLBACK_PATH;
    const port = await new Promise<number>((resolve, reject) => {
      server.listen(desiredPort ?? 0, listenHost, () => {
        const address = server.address();
        if (typeof address === 'object' && address && 'port' in address) {
          resolve(address.port);
        } else {
          reject(new Error('Failed to determine callback port'));
        }
      });
      server.once('error', reject);
    });

    const redirectUrl = overrideRedirect
      ? new URL(overrideRedirect.toString())
      : new URL(`http://${formatHost(listenHost)}:${port}${callbackPath}`);
    if (usesDynamicPort) {
      redirectUrl.port = String(port);
    }
    if (
      !overrideRedirect ||
      (!callbackListen && (overrideRedirect.pathname === '/' || overrideRedirect.pathname === ''))
    ) {
      redirectUrl.pathname = callbackPath;
    }

    const provider = new PersistentOAuthClientProvider(
      definition,
      persistence,
      redirectUrl,
      logger,
      usesDynamicPort,
      options
    );
    provider.attachServer(server);
    return { provider, close: () => provider.close() };
  }

  private attachServer(server: http.Server) {
    this.server = server;
    server.on('request', async (req, res) => {
      try {
        const parsed = new URL(req.url ?? '', this.redirectUrlValue);
        const expectedPath = this.redirectUrlValue.pathname || CALLBACK_PATH;
        if (parsed.pathname !== expectedPath) {
          res.statusCode = 404;
          res.end('Not found');
          return;
        }
        const code = parsed.searchParams.get('code');
        const error = parsed.searchParams.get('error');
        const receivedState = parsed.searchParams.get('state');
        const iss = parsed.searchParams.get('iss') ?? undefined;
        const expectedState = await this.persistence.readState();
        if (expectedState && receivedState !== expectedState) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'text/html');
          res.end('<html><body><h1>Authorization failed</h1><p>Invalid OAuth state</p></body></html>');
          this.authorizationDeferred?.reject(new Error('Invalid OAuth state'));
        } else if (code) {
          this.logger.info(`Received OAuth authorization code for ${this.definition.name}`);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end('<html><body><h1>Authorization successful</h1><p>You can return to the CLI.</p></body></html>');
          this.authorizationDeferred?.resolve({ code, iss });
        } else if (error) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'text/html');
          res.end('<html><body><h1>Authorization failed</h1><p>Return to the CLI for details.</p></body></html>');
          this.authorizationDeferred?.reject(new Error('OAuth authorization failed.'));
        } else {
          res.statusCode = 400;
          res.end('Missing authorization code');
          this.authorizationDeferred?.reject(new Error('Missing authorization code'));
        }
      } catch (error) {
        this.authorizationDeferred?.reject(error);
      }
      this.authorizationDeferred = null;
      this.clearInteractiveAuthorization();
    });
  }

  get redirectUrl(): string | URL {
    return this.redirectUrlValue;
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.metadata;
  }

  get clientMetadataUrl(): string | undefined {
    return this.definition.oauthClientMetadataUrl;
  }

  async state(): Promise<string> {
    const existing = await this.persistence.readState();
    if (existing) {
      return existing;
    }
    const state = randomUUID();
    await this.persistence.saveState(state);
    return state;
  }

  async clientInformation(ctx?: { issuer: string }): Promise<StoredOAuthClientInformation | undefined> {
    const staticClient = buildStaticClientInformation(this.definition, { redirectUrl: this.redirectUrlValue });
    if (staticClient) {
      return { ...staticClient, ...(ctx ? { issuer: ctx.issuer } : {}) };
    }
    const stored = await this.persistence.readClientInfo();
    if (ctx && stored?.issuer && !issuersMatch(stored.issuer, ctx.issuer)) {
      await this.persistence.clear('client');
      this.logger.info(`Discarded OAuth client registration for ${this.definition.name} after issuer changed.`);
      return undefined;
    }
    if (!stored) {
      const tokens = await this.persistence.readTokens();
      if (tokens && typeof tokens.refresh_token === 'string' && oauthAccessTokenNeedsRefresh(tokens)) {
        // The SDK asks for client information before tokens. Clear an expired
        // orphan here so the DCR that follows cannot redeem its old refresh
        // token outside the transaction lock; provider.tokens() then returns
        // undefined and the SDK continues to interactive authorization.
        await this.persistence.clear('tokens');
        this.logger.info(
          `Discarded expired OAuth tokens for ${this.definition.name} because no client registration is available.`
        );
      }
    }
    return stored;
  }

  async saveClientInformation(clientInformation: StoredOAuthClientInformation): Promise<void> {
    const previous = await this.persistence.readClientInfo();
    const saved = withOAuthClientGeneration(clientInformation);
    await this.persistence.saveClientInfo(saved);
    // The SDK also saves cached clients to add an issuer. That is not a new DCR.
    if (!previous || previous.client_id !== saved.client_id) {
      this.freshClientRegistration = saved;
    }
  }

  async tokens(ctx?: { issuer: string }): Promise<StoredOAuthTokens | undefined> {
    const stored = await this.persistence.readTokens();
    if (ctx && stored?.issuer && !issuersMatch(stored.issuer, ctx.issuer)) {
      await this.persistence.clear('tokens');
      this.logger.info(`Discarded OAuth tokens for ${this.definition.name} after issuer changed.`);
      return undefined;
    }
    return await this.refreshedTokens(stored);
  }

  // The SDK can redeem any refresh token it sees outside our lock. Refresh first,
  // then refuse stale credentials if another process has not yet saved a usable set.
  private async refreshedTokens(stored: StoredOAuthTokens | undefined): Promise<StoredOAuthTokens | undefined> {
    if (!stored || this.definition.auth === 'refreshable_bearer') {
      return stored;
    }
    try {
      await readCachedAccessTokenWithPersistence(this.definition, this.persistence);
    } catch (error) {
      // A refresh that discarded credentials (issuer change, rejected grant)
      // must surface as "no tokens" so the SDK reauthorizes interactively.
      this.logger.warn(
        `Could not refresh OAuth tokens for ${this.definition.name}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    const latest = await this.persistence.readTokens();
    if (latest && typeof latest.refresh_token === 'string' && oauthAccessTokenNeedsRefresh(latest)) {
      // The refresh was due and did not land: the lock is held by a live
      // refresher, or the token endpoint failed. Either way this token must not
      // reach the SDK's refresh branch.
      throw new OAuthRefreshUnavailableError(this.definition.name);
    }
    return latest;
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    await this.persistence.saveTokens(tokens);
    this.logger.info(`Saved OAuth tokens for ${this.definition.name} (${this.persistence.describe()})`);
  }

  /**
   * Keeps the SDK's post-401 refresh transaction inside the same cross-process
   * lock as proactive refresh. The SDK supplies the exact tokens attached to
   * the rejected request, so a waiter can distinguish its stale generation
   * from the winner another process persisted while it waited.
   */
  async onOAuthUnauthorized(
    context: OAuthUnauthorizedContext,
    continueDefault: ContinueOAuthUnauthorized
  ): Promise<void> {
    const rejected = context.presentedTokens;
    try {
      await withRefreshLock(this.definition, async () => {
        const latest = await reconcilePersistedTokens(this.definition, this.persistence);
        if (!rejected) {
          // An initial unauthenticated 401 starts authorization. If another flow
          // saved credentials meanwhile, retry with those instead of refreshing.
          if (!latest) await continueDefault({ fetchFn: withRefreshRequestTimeout(oauthJsonFetch) });
          return;
        }
        if (!latest) {
          throw new OAuthRefreshUnavailableError(this.definition.name);
        }
        if (!sameOAuthTokenGeneration(latest, rejected)) {
          return;
        }
        // OAuth metadata, registration, and token requests are ordinary JSON HTTP
        // traffic. The transport fetch carries MCP requestInit headers (including
        // text/event-stream), which can misclassify discovery GETs as SSE.
        await continueDefault({ fetchFn: withRefreshRequestTimeout(oauthJsonFetch) });
      });
    } catch (error) {
      if (isFileLockTimeoutError(error)) {
        throw new OAuthRefreshUnavailableError(this.definition.name, { cause: error });
      }
      throw error;
    }
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.invalidateObsoleteDynamicRegistration();
    if (this.definition.oauthRequestedScope !== undefined) {
      // Apply the operator's consent boundary after SDK discovery, challenge
      // scope selection, and offline_access augmentation on every auth path.
      authorizationUrl = new URL(authorizationUrl);
      authorizationUrl.searchParams.set('scope', this.definition.oauthRequestedScope);
    }
    this.authorizationRedirectStarted = true;
    this.ensureAuthorizationDeferred();
    const challenge = authorizationUrl.searchParams.get('code_challenge');
    if (this.hasActiveInteractiveAuthorization()) {
      // Join the in-flight transaction: drop this flow's redirect (and its unclaimed
      // verifier) so exactly one completable prompt exists for this provider.
      if (challenge) {
        this.pendingVerifiersByChallenge.delete(challenge);
      }
      this.logger.info(`Authorization already pending for ${this.definition.name}; suppressing duplicate prompt.`);
      return;
    }
    // Claim synchronously, before any await, so a concurrent redirect sees the claim.
    this.authorizationStartedAt = Date.now();
    const claimedVerifier = challenge ? this.pendingVerifiersByChallenge.get(challenge) : undefined;
    if (challenge) {
      this.pendingVerifiersByChallenge.delete(challenge);
    }
    if (claimedVerifier) {
      // Re-persist the claimed flow's verifier: a concurrent flow may have saved its own
      // between this flow's saveCodeVerifier and this claim.
      await this.persistence.saveCodeVerifier(claimedVerifier);
    }
    const request = {
      authorizationUrl: authorizationUrl.toString(),
      redirectUrl: this.redirectUrlValue.toString(),
    } satisfies OAuthAuthorizationRequest;
    if (this.options.suppressBrowserLaunch ?? suppressBrowserLaunchFromEnv()) {
      if (this.options.onAuthorizationUrl) {
        await this.options.onAuthorizationUrl(request);
        return;
      }
      // SDK send paths may not await this method. Reject the deferred so callers see
      // the error without an unhandled rejection or a browser timeout.
      const suppressed = new BrowserLaunchSuppressedError(this.definition.name);
      this.logger.warn(suppressed.message);
      const deferred = this.ensureAuthorizationDeferred();
      // Mark the rejection handled: waiters that attach later still observe it.
      deferred.promise.catch(() => {});
      deferred.reject(suppressed);
      this.clearInteractiveAuthorization();
      return;
    }
    this.logger.info(`Authorization required for ${this.definition.name}. Opening browser...`);
    __oauthInternals.openExternal(request.authorizationUrl);
    this.logger.warn(`If the browser did not open, visit ${request.authorizationUrl} manually.`);
  }

  hasAuthorizationRedirectStarted(): boolean {
    return this.authorizationRedirectStarted;
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    // Remember every verifier by its S256 challenge so redirectToAuthorization can
    // re-persist the one belonging to the flow that wins the interactive claim.
    this.pendingVerifiersByChallenge.set(challengeForVerifier(codeVerifier), codeVerifier);
    if (this.hasActiveInteractiveAuthorization()) {
      // A concurrent flow owns the pending prompt; don't clobber its persisted verifier.
      return;
    }
    await this.persistence.saveCodeVerifier(codeVerifier);
  }

  async codeVerifier(): Promise<string> {
    const value = await this.persistence.readCodeVerifier();
    if (!value) {
      throw new Error(`Missing PKCE code verifier for ${this.definition.name}`);
    }
    return value.trim();
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    if (scope === 'all' || scope === 'verifier') {
      // The pending transaction's verifier is gone; let the next flow claim a new prompt.
      this.clearInteractiveAuthorization();
    }
    await this.persistence.clear(scope);
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.persistence.saveDiscoveryState(state);
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return this.persistence.readDiscoveryState();
  }

  async saveAuthorizationServerUrl(url: string): Promise<void> {
    await this.persistence.saveAuthorizationServerUrl(url);
  }

  async authorizationServerUrl(): Promise<string | undefined> {
    return this.persistence.readAuthorizationServerUrl();
  }

  async saveResourceUrl(url: string): Promise<void> {
    await this.persistence.saveResourceUrl(url);
  }

  async resourceUrl(): Promise<string | undefined> {
    return this.persistence.readResourceUrl();
  }

  // waitForAuthorizationCode resolves once the local callback server captures a redirect.
  // The same deferred is shared with redirectToAuthorization so callback resolution is stable.
  async waitForAuthorizationCode(): Promise<string> {
    return (await this.waitForAuthorizationResponse()).code;
  }

  async waitForAuthorizationResponse(): Promise<OAuthAuthorizationResponse> {
    return this.ensureAuthorizationDeferred().promise;
  }

  async close(): Promise<void> {
    if (this.authorizationDeferred) {
      // If the CLI is tearing down mid-flow, reject the pending wait promise so runtime shutdown isn't blocked.
      this.authorizationDeferred.reject(new Error('OAuth session closed before receiving authorization code.'));
      this.authorizationDeferred = null;
      this.clearInteractiveAuthorization();
    }
    if (!this.server) {
      return;
    }
    this.server.closeAllConnections?.();
    const server = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private ensureAuthorizationDeferred(): AuthorizationDeferred {
    return (this.authorizationDeferred ??= Promise.withResolvers<OAuthAuthorizationResponse>());
  }

  private hasActiveInteractiveAuthorization(): boolean {
    if (this.authorizationStartedAt === undefined) {
      return false;
    }
    if (Date.now() - this.authorizationStartedAt > INTERACTIVE_AUTHORIZATION_TTL_MS) {
      // The prompt outlived the authorization-code timeout; treat it as abandoned.
      this.authorizationStartedAt = undefined;
      return false;
    }
    return true;
  }

  private clearInteractiveAuthorization(): void {
    this.authorizationStartedAt = undefined;
    this.pendingVerifiersByChallenge.clear();
  }

  private async invalidateObsoleteDynamicRegistration(): Promise<void> {
    if (!this.usesDynamicPort || this.definition.oauthClientId) {
      return;
    }
    let snapshot: OAuthPersistenceSnapshot;
    try {
      snapshot = await this.persistence.readSnapshot();
    } catch (error) {
      await this.close();
      throw error;
    }
    const cachedClient = snapshot.clientInfo;
    // Configuring a metadata URL does not mean the authorization server accepted
    // URL-based client IDs. The SDK falls back to DCR when support is absent, so
    // only preserve the registration when that URL is the client identity in use.
    if (cachedClient?.client_id === this.definition.oauthClientMetadataUrl) {
      return;
    }
    const redirects = redirectUris(cachedClient);
    const fresh = this.freshClientRegistration && sameOAuthClientGeneration(cachedClient, this.freshClientRegistration);
    if (
      !cachedClient ||
      redirects.length === 0 ||
      redirects.some(
        (redirect) =>
          redirect === this.redirectUrlValue.toString() ||
          (fresh && matchesFreshLoopbackRedirect(redirect, this.redirectUrlValue))
      )
    ) {
      return;
    }
    this.logger.info(
      `Redirect URI changed (${redirects.join(', ')} → ${this.redirectUrlValue.toString()}); replacing obsolete client registration before interactive authorization.`
    );
    try {
      // A failed refresh makes this exact token/client pair unusable for the
      // upcoming callback. Generation checks preserve any concurrent winner.
      await this.persistence.clearRejectedCredentials(snapshot.tokens, cachedClient);
    } catch (error) {
      await this.close();
      throw error;
    }
    throw new OAuthRedirectUriMismatchError(this.definition.name);
  }
}

export interface OAuthSession {
  provider: OAuthClientProvider & {
    waitForAuthorizationCode: () => Promise<string>;
    waitForAuthorizationResponse?: () => Promise<OAuthAuthorizationResponse>;
    hasAuthorizationRedirectStarted?: () => boolean;
  };
  waitForAuthorizationCode: () => Promise<string>;
  waitForAuthorizationResponse?: () => Promise<OAuthAuthorizationResponse>;
  hasAuthorizationRedirectStarted?: () => boolean;
  close: () => Promise<void>;
}

export async function createOAuthSession(
  definition: ServerDefinition,
  logger: OAuthLogger,
  options: OAuthSessionOptions = {}
): Promise<OAuthSession> {
  const { provider, close } = await PersistentOAuthClientProvider.create(definition, logger, options);
  return {
    provider,
    waitForAuthorizationCode: () => provider.waitForAuthorizationCode(),
    waitForAuthorizationResponse: () => provider.waitForAuthorizationResponse(),
    hasAuthorizationRedirectStarted: () => provider.hasAuthorizationRedirectStarted(),
    close,
  };
}

export interface OAuthLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

function challengeForVerifier(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function redirectUris(client: OAuthClientInformationMixed | undefined): string[] {
  if (!client || typeof client !== 'object') {
    return [];
  }
  const uris = (client as Record<string, unknown>).redirect_uris;
  if (!Array.isArray(uris)) {
    return [];
  }
  return uris.filter((uri): uri is string => typeof uri === 'string');
}

function issuersMatch(first: string, second: string): boolean {
  return (
    first === second ||
    (first.endsWith('/') && first.slice(0, -1) === second) ||
    (second.endsWith('/') && second.slice(0, -1) === first)
  );
}

export const __oauthInternals = {
  openExternal,
};

/** Parses `host:port` or `[ipv6]:port` for `oauthCallbackListen`. */
export function parseCallbackListen(value: string): { host: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value.trim());
  const port = match ? Number.parseInt(match[3] ?? '', 10) : Number.NaN;
  if (!match || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`oauthCallbackListen must be host:port, such as 127.0.0.1:8080; got '${value}'.`);
  }
  return { host: (match[1] ?? match[2]) as string, port };
}

function formatHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}
