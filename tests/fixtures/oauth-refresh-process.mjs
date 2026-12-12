import { scryptSync } from 'node:crypto';
import fs from 'node:fs/promises';
import { buildOAuthPersistence, readCachedAccessToken } from '../../dist/oauth-persistence.js';
import { withRefreshLock } from '../../dist/oauth-refresh-lock.js';
import { createOAuthSession } from '../../dist/oauth.js';
import { connectWithAuth } from '../../dist/runtime/oauth.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const fixtureClient = () =>
  Object.assign(new Client({ name: 'oauth-refresh-fixture', version: '0' }), { connect: async () => {} });

const action = process.argv[2];
const endpoint = process.env.MCPORTER_TEST_OAUTH_ENDPOINT;
const tokenCacheDir = process.env.MCPORTER_TEST_OAUTH_CACHE_DIR;
const markerKey = process.env.MCPORTER_TEST_OAUTH_MARKER_KEY;
if (!action || !endpoint || !tokenCacheDir || !markerKey) {
  throw new Error(
    'Expected action, MCPORTER_TEST_OAUTH_ENDPOINT, MCPORTER_TEST_OAUTH_CACHE_DIR, and MCPORTER_TEST_OAUTH_MARKER_KEY.'
  );
}
const markerKeyBytes = Buffer.from(markerKey, 'hex');

const serverName = process.env.MCPORTER_TEST_OAUTH_SERVER_NAME ?? 'oauth-refresh-process';
const seedRefreshToken = process.env.MCPORTER_TEST_OAUTH_SEED_REFRESH ?? 'fresh-process-refresh-token';
const seedIssuer = process.env.MCPORTER_TEST_OAUTH_ISSUER;
const seedClientIssuer = process.env.MCPORTER_TEST_OAUTH_CLIENT_ISSUER ?? seedIssuer;
const discoveryIssuer = process.env.MCPORTER_TEST_OAUTH_DISCOVERY_ISSUER ?? seedIssuer;
const resourceMetadataUrl = process.env.MCPORTER_TEST_OAUTH_RESOURCE_METADATA_URL;

const definition = {
  name: serverName,
  command: { kind: 'http', url: new URL(endpoint) },
  auth: 'oauth',
  tokenCacheDir,
};
const logger = { info() {}, warn() {}, error() {}, debug() {} };

// Credential values must never reach stdout, CI logs, or failure artifacts, so
// callers compare opaque markers instead of tokens.
function marker(value) {
  return typeof value === 'string' && value.length > 0
    ? scryptSync(value, markerKeyBytes, 8).toString('hex').slice(0, 12)
    : null;
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function snapshot() {
  return await (await buildOAuthPersistence(definition, logger)).readSnapshot();
}

if (action === 'seed-legacy-directory') {
  await fs.mkdir(tokenCacheDir, { recursive: true });
  await Promise.all([
    fs.writeFile(
      `${tokenCacheDir}/client.json`,
      JSON.stringify({
        client_id: 'fresh-process-client',
        redirect_uris: ['http://127.0.0.1:41000/callback'],
        token_endpoint_auth_method: 'none',
      })
    ),
    fs.writeFile(
      `${tokenCacheDir}/tokens.json`,
      JSON.stringify({
        access_token: 'expired-process-token',
        token_type: 'Bearer',
        refresh_token: seedRefreshToken,
        expires_at: 1,
      })
    ),
    fs.writeFile(
      `${tokenCacheDir}/discovery.json`,
      JSON.stringify({
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
        ...(discoveryIssuer ? { authorizationServerUrl: discoveryIssuer } : {}),
      })
    ),
    fs.writeFile(`${tokenCacheDir}/server_url.txt`, endpoint),
  ]);
  emit({ seeded: true, format: 'legacy-directory', refreshMarker: marker(seedRefreshToken) });
} else if (action === 'seed') {
  const persistence = await buildOAuthPersistence(definition, logger);
  await persistence.saveClientInfo({
    client_id: 'fresh-process-client',
    redirect_uris: ['http://127.0.0.1:41000/callback'],
    token_endpoint_auth_method: 'none',
    ...(seedClientIssuer ? { issuer: seedClientIssuer } : {}),
  });
  await persistence.saveTokens({
    access_token: 'expired-process-token',
    token_type: 'Bearer',
    refresh_token: seedRefreshToken,
    expires_at: 1,
    ...(seedIssuer ? { issuer: seedIssuer } : {}),
  });
  if (resourceMetadataUrl || discoveryIssuer) {
    await persistence.saveDiscoveryState({
      ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
      ...(discoveryIssuer ? { authorizationServerUrl: discoveryIssuer } : {}),
    });
  }
  emit({ seeded: true, refreshMarker: marker(seedRefreshToken) });
} else if (action === 'snapshot') {
  const stored = await snapshot();
  emit({
    accessMarker: marker(stored.tokens?.access_token),
    clientId: stored.clientInfo?.client_id ?? null,
    clientIssuer: stored.clientInfo?.issuer ?? null,
    discoveryIssuer: stored.discoveryState?.authorizationServerUrl ?? null,
    expiresAt: stored.tokens?.expires_at ?? stored.tokens?.expiresAt ?? null,
    redirectUris: stored.clientInfo?.redirect_uris ?? null,
    refreshMarker: marker(stored.tokens?.refresh_token),
    resourceMetadataUrl: stored.discoveryState?.resourceMetadataUrl ?? null,
    tokenEndpointAuthMethod: stored.clientInfo?.token_endpoint_auth_method ?? null,
    tokenType: stored.tokens?.token_type ?? null,
    tokenIssuer: stored.tokens?.issuer ?? null,
  });
} else if (action === 'seed-post-401') {
  const persistence = await buildOAuthPersistence(definition, logger);
  await persistence.saveClientInfo({
    client_id: 'fresh-process-client',
    redirect_uris: ['http://127.0.0.1:41000/callback'],
    token_endpoint_auth_method: 'none',
  });
  await persistence.saveTokens({
    access_token: 'post-401-access',
    token_type: 'Bearer',
    refresh_token: seedRefreshToken,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  });
  emit({ seeded: true, refreshMarker: marker(seedRefreshToken) });
} else if (action === 'refresh') {
  const accessToken = await readCachedAccessToken(definition, logger);
  let authorizationPrompts = 0;
  const session = await createOAuthSession(definition, logger, {
    suppressBrowserLaunch: true,
    onAuthorizationUrl: () => {
      authorizationPrompts += 1;
    },
  });
  await connectWithAuth(fixtureClient(), { close: async () => {} }, session, logger, {
    serverName: definition.name,
    serverUrl: endpoint,
    fetchFn: fetch,
  });
  const stored = await snapshot();
  emit({
    accessToken,
    authorizationPrompts,
    clientId: stored.clientInfo?.client_id,
    refreshToken: stored.tokens?.refresh_token,
  });
} else if (action === 'refresh-cached') {
  // The cached-read path: the header-injection route every connect takes.
  const accessToken = await readCachedAccessToken(definition, logger);
  const stored = await snapshot();
  emit({
    accessMarker: marker(accessToken),
    persistedAccessMarker: marker(stored.tokens?.access_token),
    persistedRefreshMarker: marker(stored.tokens?.refresh_token),
  });
} else if (action === 'refresh-connect') {
  // The provider path: proactive authorization before an oauth connect.
  let authorizationPrompts = 0;
  const session = await createOAuthSession(definition, logger, {
    suppressBrowserLaunch: true,
    onAuthorizationUrl: () => {
      authorizationPrompts += 1;
    },
  });
  let refreshUnavailable = false;
  try {
    await connectWithAuth(fixtureClient(), { close: async () => {} }, session, logger, {
      serverName: definition.name,
      serverUrl: endpoint,
      fetchFn: fetch,
    });
  } catch (error) {
    // The provider refuses to hand the SDK a redeemable stale token when a due
    // refresh could not land, so the connect fails instead of replaying it.
    if (!/Could not refresh OAuth credentials/.test(String(error?.message ?? error))) {
      throw error;
    }
    refreshUnavailable = true;
  } finally {
    // connectWithAuth only closes the session on its success path, and the
    // callback server would otherwise keep this fixture process alive.
    await session.close().catch(() => {});
  }
  const stored = await snapshot();
  emit({
    authorizationPrompts,
    refreshUnavailable,
    persistedAccessMarker: marker(stored.tokens?.access_token),
    persistedRefreshMarker: marker(stored.tokens?.refresh_token),
  });
} else if (action === 'post-401-refresh') {
  const session = await createOAuthSession(definition, logger, { suppressBrowserLaunch: true });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: session.provider });
  try {
    await transport.start();
    await transport.send({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'post-401', progress: 1 },
    });
  } finally {
    await transport.close().catch(() => {});
    await session.close().catch(() => {});
  }
  const stored = await snapshot();
  emit({
    persistedAccessMarker: marker(stored.tokens?.access_token),
    persistedRefreshMarker: marker(stored.tokens?.refresh_token),
  });
} else if (action === 'redeem-without-persisting') {
  // Simulates a process killed between the token response and the persist: the
  // provider has rotated the refresh token, local state still holds the spent
  // one. The next caller replays it, which is what the recovery must absorb.
  const stored = await snapshot();
  const response = await fetch(new URL('/token', endpoint), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: stored.tokens?.refresh_token ?? '',
      client_id: stored.clientInfo?.client_id ?? '',
    }),
  });
  emit({ redeemed: response.ok, persistSkipped: true });
} else if (action === 'hold-refresh-lock') {
  await withRefreshLock(definition, async () => {
    emit({ holding: true });
    await new Promise(() => {});
  });
} else {
  throw new Error(`Unknown action '${action}'.`);
}
