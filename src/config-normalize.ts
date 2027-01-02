import fs from 'node:fs';
import path from 'node:path';
import type {
  CommandSpec,
  RawEntry,
  RawRefresh,
  RefreshableBearerOptions,
  ServerDefinition,
  ServerLoggingOptions,
  ServerSource,
} from './config-schema.js';
import { expandHome, resolveEnvPlaceholders } from './env.js';
import { hasDynamicChromePortPlaceholder, resolveLifecycle } from './lifecycle.js';
import { withoutAuthorization } from './runtime-header-utils.js';

export function normalizeServerEntry(
  name: string,
  raw: RawEntry,
  baseDir: string,
  source: ServerSource,
  sources: readonly ServerSource[],
  context: { env?: NodeJS.ProcessEnv; home?: string } = {}
): ServerDefinition {
  const dynamicChromePort = hasDynamicChromePortPlaceholder(collectRawCommandTokens(raw));
  raw = resolveConfigEnvPlaceholders(name, raw, context.env);
  const description = raw.description;
  const env = raw.env ? { ...raw.env } : undefined;
  const auth = normalizeAuth(raw.auth);
  const tokenCacheDir = normalizePath(raw.tokenCacheDir ?? raw.token_cache_dir, context.home);
  const clientName = raw.clientName ?? raw.client_name;
  const protocolVersion = raw.protocolVersion ?? raw.protocol_version;
  const chromeDevtoolsRelay = raw.chromeDevtoolsRelay ?? raw.chrome_devtools_relay;
  const oauthClientId = raw.oauthClientId ?? raw.oauth_client_id ?? undefined;
  const oauthClientSecret = raw.oauthClientSecret ?? raw.oauth_client_secret ?? undefined;
  const oauthClientSecretEnv = raw.oauthClientSecretEnv ?? raw.oauth_client_secret_env ?? undefined;
  const oauthTokenEndpointAuthMethod =
    raw.oauthTokenEndpointAuthMethod ?? raw.oauth_token_endpoint_auth_method ?? undefined;
  const oauthRedirectUrl = raw.oauthRedirectUrl ?? raw.oauth_redirect_url ?? undefined;
  const oauthCallbackListen = raw.oauthCallbackListen ?? raw.oauth_callback_listen ?? undefined;
  const oauthClientMetadataUrl = raw.oauthClientMetadataUrl ?? raw.oauth_client_metadata_url ?? undefined;
  const oauthScope = raw.oauthScope ?? raw.oauth_scope ?? undefined;
  const oauthRequestedScope = raw.oauthRequestedScope ?? raw.oauth_requested_scope ?? undefined;
  const refresh = normalizeRefresh(raw.refresh);
  const httpFetch = raw.httpFetch ?? raw.http_fetch;
  const oauthCommandRaw = raw.oauthCommand ?? raw.oauth_command;
  const oauthCommand = oauthCommandRaw ? { args: [...oauthCommandRaw.args] } : undefined;
  const bearerTokenEnv = raw.bearerTokenEnv ?? raw.bearer_token_env;

  const httpUrl = getUrl(raw);
  const stdio = getCommand(raw, baseDir, context.home);

  let command: CommandSpec;

  if (httpUrl) {
    command = {
      kind: 'http',
      url: new URL(httpUrl),
      headers: ensureHttpAcceptHeader(buildHeaders(raw.headers, raw.bearerToken ?? raw.bearer_token, bearerTokenEnv)),
    };
  } else if (stdio) {
    command = {
      kind: 'stdio',
      command: stdio.command,
      args: stdio.args,
      cwd: resolveCwd(raw.cwd, baseDir, context.home),
    };
  } else {
    throw new Error(`Server '${name}' is missing a baseUrl/url or command definition in mcporter.json`);
  }

  const lifecycle = resolveLifecycle(name, raw.lifecycle, command, { dynamicChromePort });
  const logging = normalizeLogging(raw.logging);
  const allowedTools = raw.allowedTools ?? raw.allowed_tools;
  const blockedTools = raw.blockedTools ?? raw.blocked_tools;

  const defaultedOauthCommand =
    !oauthCommand && name.toLowerCase() === 'gmail' && command.kind === 'stdio'
      ? { args: ['auth', 'http://localhost:3000/oauth2callback'] }
      : oauthCommand;

  return {
    name,
    description,
    command,
    env,
    bearerTokenEnv,
    auth,
    tokenCacheDir,
    clientName,
    protocolVersion,
    chromeDevtoolsRelay,
    oauthClientId,
    oauthClientSecret,
    oauthClientSecretEnv,
    oauthTokenEndpointAuthMethod,
    oauthRedirectUrl,
    oauthCallbackListen,
    oauthClientMetadataUrl,
    oauthScope,
    oauthRequestedScope,
    oauthCommand: defaultedOauthCommand,
    refresh,
    httpFetch,
    source,
    sources,
    lifecycle,
    logging,
    ...(allowedTools !== undefined ? { allowedTools: [...allowedTools] } : {}),
    ...(blockedTools !== undefined ? { blockedTools: [...blockedTools] } : {}),
  };
}

function resolveConfigEnvPlaceholders(name: string, raw: RawEntry, env = process.env): RawEntry {
  return resolveConfigEnvValue(name, raw, [], env) as RawEntry;
}

function resolveConfigEnvValue(
  name: string,
  value: unknown,
  pathSegments: readonly string[],
  env: NodeJS.ProcessEnv
): unknown {
  if (typeof value === 'string') {
    if (!value.includes('$') || shouldDeferEnvResolution(pathSegments)) {
      return value;
    }
    try {
      return resolveEnvPlaceholders(value, env);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const field = pathSegments.join('.') || '<root>';
      throw new Error(`Server '${name}' field '${field}' has unresolved env placeholder: ${message}`, { cause: error });
    }
  }

  if (Array.isArray(value)) {
    return value.map((entry, index) => resolveConfigEnvValue(name, entry, [...pathSegments, String(index)], env));
  }

  if (value && typeof value === 'object') {
    const resolved: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      resolved[key] = resolveConfigEnvValue(name, entry, [...pathSegments, key], env);
    }
    return resolved;
  }

  return value;
}

function shouldDeferEnvResolution(pathSegments: readonly string[]): boolean {
  const [root] = pathSegments;
  const field = pathSegments.at(-1) ?? '';
  return (
    root === 'headers' ||
    root === 'env' ||
    field === 'bearerToken' ||
    field === 'bearer_token' ||
    field.endsWith('Env') ||
    field.endsWith('_env')
  );
}

function normalizeAuth(auth: string | undefined): string | undefined {
  if (!auth) {
    return undefined;
  }
  if (auth.toLowerCase() === 'oauth') {
    return 'oauth';
  }
  if (auth.toLowerCase() === 'refreshable_bearer') {
    return 'refreshable_bearer';
  }
  return undefined;
}

function normalizeRefresh(raw: RawRefresh | undefined): RefreshableBearerOptions | undefined {
  const tokenEndpoint = raw?.tokenEndpoint ?? raw?.token_endpoint;
  if (!tokenEndpoint) {
    return undefined;
  }
  return {
    tokenEndpoint,
    clientIdEnv: raw?.clientIdEnv ?? raw?.client_id_env,
    clientSecretEnv: raw?.clientSecretEnv ?? raw?.client_secret_env,
    clientAuthMethod: raw?.clientAuthMethod ?? raw?.client_auth_method,
    refreshSkewSeconds: raw?.refreshSkewSeconds ?? raw?.refresh_skew_seconds,
    accessTokenEnv: raw?.accessTokenEnv ?? raw?.access_token_env,
  };
}

function normalizePath(input: string | undefined, home?: string): string | undefined {
  if (!input) {
    return undefined;
  }
  return expandHome(input, home);
}

function resolveCwd(input: string | undefined, baseDir: string, home?: string): string {
  if (!input) {
    return baseDir;
  }
  return path.resolve(baseDir, expandHome(input, home));
}

function getUrl(raw: RawEntry): string | undefined {
  return raw.baseUrl ?? raw.base_url ?? raw.url ?? raw.serverUrl ?? raw.server_url ?? undefined;
}

function collectRawCommandTokens(raw: RawEntry): string[] {
  const commandValue = raw.command ?? raw.executable;
  if (Array.isArray(commandValue)) {
    return commandValue.filter((token): token is string => typeof token === 'string');
  }
  if (typeof commandValue === 'string' && commandValue.length > 0) {
    return Array.isArray(raw.args) ? [commandValue, ...raw.args] : [commandValue];
  }
  return [];
}

function getCommand(raw: RawEntry, baseDir: string, home?: string): { command: string; args: string[] } | undefined {
  const commandValue = raw.command ?? raw.executable;
  if (Array.isArray(commandValue)) {
    if (commandValue.length === 0 || typeof commandValue[0] !== 'string') {
      return undefined;
    }
    return { command: commandValue[0], args: commandValue.slice(1) };
  }
  if (typeof commandValue === 'string' && commandValue.length > 0) {
    const args = Array.isArray(raw.args) ? raw.args : [];
    if (args.length > 0) {
      return { command: commandValue, args };
    }
    if (isExistingCommandPath(commandValue, baseDir, home)) {
      return { command: commandValue.trim(), args: [] };
    }
    const tokens = parseCommandString(commandValue);
    if (tokens.length === 0) {
      return undefined;
    }
    const [commandToken, ...rest] = tokens;
    if (!commandToken) {
      return undefined;
    }
    return { command: commandToken, args: rest };
  }
  return undefined;
}

function isExistingCommandPath(value: string, baseDir: string, home?: string): boolean {
  const trimmed = value.trim();
  if ((!trimmed.includes(' ') && !trimmed.includes('\\')) || !looksLikePath(trimmed)) {
    return false;
  }
  const expanded = expandHome(trimmed, home);
  // Unquoted relative paths resolve against the child cwd, which can differ from baseDir.
  if (!trimmed.includes(' ') && !path.isAbsolute(expanded)) {
    return false;
  }
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
  try {
    return fs.statSync(resolved).isFile();
  } catch {
    return false;
  }
}

function looksLikePath(value: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('~/')
  );
}

export function buildHeaders(
  configured: Record<string, string> | undefined,
  bearerToken: string | undefined,
  bearerTokenEnv: string | undefined
): Record<string, string> | undefined {
  if (bearerTokenEnv) return withoutAuthorization(configured);
  if (bearerToken) return { ...withoutAuthorization(configured), Authorization: `Bearer ${bearerToken}` };
  return configured;
}

function ensureHttpAcceptHeader(headers?: Record<string, string>): Record<string, string> | undefined {
  const requiredAccept = 'application/json, text/event-stream';
  const normalized = headers ? { ...headers } : {};
  const acceptKey = Object.keys(normalized).find((key) => key.toLowerCase() === 'accept');
  const currentValue = acceptKey ? normalized[acceptKey] : undefined;
  if (!currentValue || !hasRequiredAcceptTokens(currentValue)) {
    normalized[acceptKey ?? 'accept'] = requiredAccept;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function hasRequiredAcceptTokens(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.includes('application/json') && lower.includes('text/event-stream');
}

function parseCommandString(value: string): string[] {
  const command = value.trim();
  const result: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let hasQuotedSegment = false;

  for (let index = 0; index < command.length; index++) {
    const char = command.charAt(index);
    if (char === '\\') {
      const next = command.charAt(index + 1);
      const quoted = inSingleQuote || inDoubleQuote;
      if (quoted && !current && /^\\\\[^\\/"']+\\[^\\/"'$\s]/.test(command.slice(index))) {
        current += '\\\\';
        index++;
      } else if (next && (!quoted || /[\s"'/\\$]/.test(next))) {
        current += next;
        index++;
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" && !inDoubleQuote) {
      hasQuotedSegment = true;
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      hasQuotedSegment = true;
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (char === ' ' && !inSingleQuote && !inDoubleQuote) {
      if (current.length > 0 || hasQuotedSegment) {
        result.push(current);
        current = '';
        hasQuotedSegment = false;
      }
      continue;
    }

    current += char;
  }

  if (current.length > 0 || hasQuotedSegment) {
    result.push(current);
  }

  return result;
}

export { ensureHttpAcceptHeader };

function normalizeLogging(raw?: { daemon?: { enabled?: boolean } }): ServerLoggingOptions | undefined {
  if (!raw) {
    return undefined;
  }
  if (raw.daemon) {
    const logging: ServerLoggingOptions = { daemon: { enabled: raw.daemon.enabled } };
    return logging;
  }
  return undefined;
}
