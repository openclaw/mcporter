import type {
  OAuthClientInformationMixed,
  OAuthDiscoveryState,
  OAuthTokens,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import type { ServerDefinition } from './config.js';
import type { Logger } from './logging.js';
import {
  clearLegacyOAuthArtifacts,
  createOAuthPersistenceStores as buildOAuthPersistence,
} from './oauth-persistence-stores.js';
import { readCachedAccessTokenWithPersistence } from './oauth-token-refresh.js';

export type OAuthClearScope = 'all' | 'client' | 'tokens' | 'verifier' | 'state' | 'discovery';

export interface OAuthPersistenceSnapshot {
  readonly tokens?: StoredOAuthTokens;
  readonly clientInfo?: StoredOAuthClientInformation;
  readonly codeVerifier?: string;
  readonly state?: string;
  readonly discoveryState?: OAuthDiscoveryState;
  readonly authorizationServerUrl?: string;
  readonly resourceUrl?: string;
}

export interface OAuthPersistence {
  describe(): string;
  readSnapshot(): Promise<OAuthPersistenceSnapshot>;
  readTokens(): Promise<StoredOAuthTokens | undefined>;
  // A partial write can leave a spent token in the first store. Compare every
  // store before redeeming a rotating refresh token.
  readTokensPerStore?(): Promise<OAuthTokens[]>;
  saveTokens(tokens: StoredOAuthTokens): Promise<void>;
  readClientInfo(): Promise<StoredOAuthClientInformation | undefined>;
  saveClientInfo(info: StoredOAuthClientInformation): Promise<void>;
  readCodeVerifier(): Promise<string | undefined>;
  saveCodeVerifier(value: string): Promise<void>;
  readState(): Promise<string | undefined>;
  saveState(value: string): Promise<void>;
  readDiscoveryState(): Promise<OAuthDiscoveryState | undefined>;
  saveDiscoveryState(value: OAuthDiscoveryState): Promise<void>;
  readAuthorizationServerUrl(): Promise<string | undefined>;
  saveAuthorizationServerUrl(value: string): Promise<void>;
  readResourceUrl(): Promise<string | undefined>;
  saveResourceUrl(value: string): Promise<void>;
  clear(scope: OAuthClearScope): Promise<void>;
  // Clears a rejected token generation and, when supplied, only the exact
  // client registration used by that refresh. Concurrent auth state survives.
  clearRejectedCredentials(
    expectedTokens?: OAuthTokens,
    expectedClientInfo?: OAuthClientInformationMixed
  ): Promise<void>;
}

export { buildOAuthPersistence };

export async function clearOAuthCaches(
  definition: ServerDefinition,
  logger?: Logger,
  scope: OAuthClearScope = 'all'
): Promise<void> {
  const persistence = await buildOAuthPersistence(definition, logger);
  // tokenCacheDir is user-influenced (config import; normalizePath only expands ~).
  // DirectoryPersistence.clear already unlinks known credential filenames.
  await persistence.clear(scope);

  await clearLegacyOAuthArtifacts(definition, logger, scope);
}

export async function readCachedAccessToken(
  definition: ServerDefinition,
  logger?: Logger
): Promise<string | undefined> {
  const persistence = await buildOAuthPersistence(definition, logger);
  return await readCachedAccessTokenWithPersistence(definition, persistence, logger);
}
