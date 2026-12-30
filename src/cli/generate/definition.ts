import fs from 'node:fs/promises';
import path from 'node:path';
import {
  loadServerDefinitions,
  type RawLifecycle,
  type RefreshableBearerOptions,
  type ServerDefinition,
  type ServerLoggingOptions,
} from '../../config.js';
import { normalizeServerEntry } from '../../config-normalize.js';
import {
  RawEntrySchema,
  type ServerSource,
  type VaultEncryptionPolicy,
  VaultEncryptionPolicySchema,
} from '../../config-schema.js';
import { configStructureError, rethrowConfigFileError } from '../../config/read-config.js';
import { isRecord, parseJsonBuffer } from '../../config/imports/shared.js';
import { resolveLifecycle } from '../../lifecycle.js';
import { withoutAuthorization } from '../../runtime-header-utils.js';
import type { Runtime, ServerToolInfo } from '../../runtime.js';
import { createRuntime } from '../../runtime.js';
import { extractHttpServerTarget } from '../http-utils.js';
import { findServerByHttpUrl, unknownServerError } from '../server-lookup.js';
import { UnknownServerError } from '../../unknown-server-error.js';

export interface ResolvedServer {
  definition: ServerDefinition;
  name: string;
}

type DefinitionInput =
  | ServerDefinition
  | (Record<string, unknown> & {
      name: string;
      command?: unknown;
      args?: unknown;
    });

export async function resolveServerDefinition(
  serverRef: string,
  configPath?: string,
  rootDir?: string
): Promise<ResolvedServer> {
  const trimmed = serverRef.trim();

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const parsed = JSON.parse(trimmed) as DefinitionInput;
    if (!parsed.name) {
      throw new Error("Inline server definition must include a 'name' field.");
    }
    return { definition: normalizeDefinition(parsed), name: parsed.name };
  }

  const possiblePath = path.resolve(trimmed);
  try {
    const buffer = await fs.readFile(possiblePath, 'utf8');
    const parsed = parseJsonBuffer(buffer);
    if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) {
      throw configStructureError(possiblePath, 'does not contain mcpServers');
    }
    const first = Object.entries(parsed.mcpServers)[0];
    if (!first) {
      throw configStructureError(possiblePath, 'does not define any servers');
    }
    const [name, value] = first;
    const raw = isRecord(value) ? value : {};
    // The file's top-level policy applies to every server, as loadServerDefinitions does.
    const policy = getVaultEncryptionPolicy(parsed.oauthVaultEncryption);
    const withPolicy = (definition: ServerDefinition): ServerDefinition =>
      policy === undefined ? definition : { ...definition, oauthVaultEncryption: policy };
    // Preserve the existing normalized-command and command-as-URL file forms.
    // Ordinary mcporter config entries use the same parsing/normalization as discovery.
    if (isRecord(raw.command) || (typeof raw.command === 'string' && /^https?:\/\//i.test(raw.command))) {
      return { definition: withPolicy(normalizeDefinition({ name, ...raw })), name };
    }
    const source: ServerSource = { kind: 'local', path: possiblePath };
    return {
      definition: withPolicy(
        normalizeServerEntry(name, RawEntrySchema.parse(value), path.dirname(possiblePath), source, [source])
      ),
      name,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      rethrowConfigFileError(possiblePath, error);
    }
  }

  const definitions = await loadServerDefinitions({
    configPath,
    rootDir,
  });
  const matchByName = definitions.find((def) => def.name === trimmed);
  if (matchByName) {
    return { definition: matchByName, name: matchByName.name };
  }

  const httpTarget = extractHttpServerTarget(trimmed);
  if (httpTarget) {
    const name = findServerByHttpUrl(definitions, httpTarget);
    const definition = definitions.find((entry) => entry.name === name);
    if (definition) return { definition, name: definition.name };
  }
  throw unknownServerError(
    { getDefinitions: () => definitions },
    trimmed,
    new UnknownServerError(
      `Unknown MCP server '${trimmed}'. Provide a name from config, a JSON file, inline JSON, or an HTTP URL that matches a configured server.`
    )
  );
}

export async function fetchTools(
  definition: ServerDefinition,
  serverName: string,
  configPath?: string,
  rootDir?: string
): Promise<{ tools: ServerToolInfo[]; derivedDescription?: string }> {
  const base = await createRuntime({
    configPath,
    rootDir,
    servers: [definition],
  });
  const { createGeneratedKeepAliveRuntime } = await import('../../generated-daemon-runtime.js');
  const context = await createGeneratedKeepAliveRuntime(base, definition);
  const { runtime } = context;
  try {
    const tools = await runtime.listTools(serverName, { includeSchema: true });
    const derivedDescription = definition.description
      ? undefined
      : await deriveDefinitionDescription(runtime, serverName);
    return { tools, derivedDescription };
  } finally {
    await context.close(serverName);
  }
}

async function deriveDefinitionDescription(runtime: Runtime, serverName: string): Promise<string | undefined> {
  try {
    if (runtime.getServerMetadata) {
      const { instructions, serverInfo } = await runtime.getServerMetadata(serverName);
      return pickDescription(instructions, serverInfo);
    }
    const context = await runtime.connect(serverName);
    const instructions =
      typeof context.client.getInstructions === 'function' ? context.client.getInstructions() : undefined;
    const serverInfo =
      typeof context.client.getServerVersion === 'function' ? context.client.getServerVersion() : undefined;
    return pickDescription(instructions, serverInfo);
  } catch {
    // Ignore metadata lookup failures; fallback description will be used instead.
    return undefined;
  }
}

function pickDescription(
  instructions: unknown,
  serverInfo: { title?: unknown; name?: unknown } | undefined
): string | undefined {
  const ordered = [instructions, serverInfo?.title, serverInfo?.name];
  for (const candidate of ordered) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

export function normalizeDefinition(def: DefinitionInput): ServerDefinition {
  const name = def.name;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('Server definition must include a name.');
  }

  const description = typeof def.description === 'string' ? def.description : undefined;
  const env = toStringRecord(def.env);
  const auth = typeof def.auth === 'string' ? def.auth : undefined;
  const record = def as Record<string, unknown>;
  const bearerTokenEnv = stringFromAliases(record, 'bearerTokenEnv', 'bearer_token_env');
  const tokenCacheDir = stringFromAliases(record, 'tokenCacheDir', 'token_cache_dir');
  const clientName = stringFromAliases(record, 'clientName', 'client_name');
  const protocolVersion = getProtocolVersion(record.protocolVersion ?? record.protocol_version);
  const chromeDevtoolsRelay = getChromeDevtoolsRelayPolicy(record.chromeDevtoolsRelay ?? record.chrome_devtools_relay);
  const oauthClientId = stringFromAliases(record, 'oauthClientId', 'oauth_client_id');
  const oauthClientSecret = stringFromAliases(record, 'oauthClientSecret', 'oauth_client_secret');
  const oauthClientSecretEnv = stringFromAliases(record, 'oauthClientSecretEnv', 'oauth_client_secret_env');
  const oauthTokenEndpointAuthMethod = stringFromAliases(
    record,
    'oauthTokenEndpointAuthMethod',
    'oauth_token_endpoint_auth_method'
  );
  const oauthRedirectUrl = stringFromAliases(record, 'oauthRedirectUrl', 'oauth_redirect_url');
  const oauthCallbackListen = stringFromAliases(record, 'oauthCallbackListen', 'oauth_callback_listen');
  const oauthClientMetadataUrl = stringFromAliases(record, 'oauthClientMetadataUrl', 'oauth_client_metadata_url');
  const oauthScope = stringFromAliases(record, 'oauthScope', 'oauth_scope');
  const oauthRequestedScope = stringFromAliases(record, 'oauthRequestedScope', 'oauth_requested_scope');
  const oauthVaultEncryption = getVaultEncryptionPolicy(record.oauthVaultEncryption ?? record.oauth_vault_encryption);
  const refresh = getRefresh(record.refresh);
  const httpFetch = normalizeHttpFetch(stringFromAliases(record, 'httpFetch', 'http_fetch'));
  const headers = toStringRecord(record.headers);
  const oauthCommand = getOauthCommand(record.oauthCommand ?? record.oauth_command);
  const rawLifecycle = getRawLifecycle(record.lifecycle);
  const logging = getLogging(record.logging);
  const allowedTools = getOptionalStringArray(record.allowedTools ?? record.allowed_tools, 'allowedTools');
  const blockedTools = getOptionalStringArray(record.blockedTools ?? record.blocked_tools, 'blockedTools');
  if (allowedTools !== undefined && blockedTools !== undefined) {
    throw new Error(`Server definition '${name}' cannot specify both allowedTools and blockedTools.`);
  }
  const command = normalizeCommand(def.command, record.args, headers);
  return {
    name,
    description,
    command:
      command.kind === 'http' && bearerTokenEnv
        ? { ...command, headers: withoutAuthorization(command.headers) }
        : command,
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
    oauthCommand,
    refresh,
    httpFetch,
    ...(oauthVaultEncryption === undefined ? {} : { oauthVaultEncryption }),
    lifecycle: resolveLifecycle(name, rawLifecycle, command),
    logging,
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(blockedTools !== undefined ? { blockedTools } : {}),
  };
}

function isCommandSpec(value: unknown): value is ServerDefinition['command'] {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { kind?: unknown };
  if (candidate.kind === 'http') {
    return 'url' in candidate;
  }
  if (candidate.kind === 'stdio') {
    return 'command' in candidate;
  }
  return false;
}

function normalizeCommand(
  value: unknown,
  rawArgs: unknown,
  headers?: Record<string, string>
): ServerDefinition['command'] {
  if (isCommandSpec(value)) {
    if (value.kind === 'stdio') {
      return { kind: 'stdio', command: value.command, args: [...value.args], cwd: value.cwd ?? process.cwd() };
    }
    const url = value.url instanceof URL ? value.url : new URL(String(value.url));
    const mergedHeaders = value.headers && headers ? { ...value.headers, ...headers } : value.headers || headers;
    return { kind: 'http', url, ...(mergedHeaders ? { headers: mergedHeaders } : {}) };
  }

  let command: string;
  let args: string[];
  if (typeof value === 'string' && value.trim()) {
    command = value;
    args = getStringArray(rawArgs) ?? [];
  } else if (Array.isArray(value) && value.length) {
    const [first, ...rest] = value;
    if (typeof first !== 'string' || !rest.every((entry) => typeof entry === 'string')) {
      throw new Error('Command array must contain only strings.');
    }
    command = first;
    args = rest;
  } else {
    throw new Error('Server definition must include command information.');
  }
  if (command.startsWith('http://') || command.startsWith('https://')) {
    return { kind: 'http', url: new URL(command), ...(headers ? { headers } : {}) };
  }
  return { kind: 'stdio', command, args, cwd: process.cwd() };
}

function getStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries = value.filter((item): item is string => typeof item === 'string');
  return entries.length > 0 ? entries : undefined;
}

function getOptionalStringArray(value: unknown, fieldName: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`${fieldName} must be an array of strings.`);
  }
  return [...value];
}

function getRawLifecycle(value: unknown): RawLifecycle | undefined {
  if (value === 'keep-alive' || value === 'ephemeral') {
    return value;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as { mode?: unknown; idleTimeoutMs?: unknown };
    if (record.mode === 'keep-alive' || record.mode === 'ephemeral') {
      return {
        mode: record.mode,
        ...(typeof record.idleTimeoutMs === 'number' ? { idleTimeoutMs: record.idleTimeoutMs } : {}),
      };
    }
  }
  return undefined;
}

function getLogging(value: unknown): ServerLoggingOptions | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const daemon = (value as { daemon?: unknown }).daemon;
  if (typeof daemon !== 'object' || daemon === null) {
    return undefined;
  }
  const enabled = (daemon as { enabled?: unknown }).enabled;
  return typeof enabled === 'boolean' ? { daemon: { enabled } } : { daemon: {} };
}

function getOauthCommand(value: unknown): ServerDefinition['oauthCommand'] | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const args = getStringArray((value as { args?: unknown }).args);
  return args ? { args } : undefined;
}

function getRefresh(value: unknown): RefreshableBearerOptions | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const tokenEndpoint = stringFromAliases(record, 'tokenEndpoint', 'token_endpoint');
  if (!tokenEndpoint) {
    return undefined;
  }
  const refreshSkewSeconds = record.refreshSkewSeconds ?? record.refresh_skew_seconds;
  return {
    tokenEndpoint,
    clientIdEnv: stringFromAliases(record, 'clientIdEnv', 'client_id_env'),
    clientSecretEnv: stringFromAliases(record, 'clientSecretEnv', 'client_secret_env'),
    clientAuthMethod: stringFromAliases(record, 'clientAuthMethod', 'client_auth_method'),
    ...(typeof refreshSkewSeconds === 'number' && Number.isInteger(refreshSkewSeconds) && refreshSkewSeconds >= 0
      ? { refreshSkewSeconds }
      : {}),
    accessTokenEnv: stringFromAliases(record, 'accessTokenEnv', 'access_token_env'),
  };
}

function normalizeHttpFetch(value: string | undefined): ServerDefinition['httpFetch'] | undefined {
  return value === 'default' || value === 'node-http1' ? value : undefined;
}

function getProtocolVersion(value: unknown): ServerDefinition['protocolVersion'] | undefined {
  return value === 'auto' || value === 'legacy' || value === '2026-07-28' ? value : undefined;
}

function getChromeDevtoolsRelayPolicy(value: unknown): ServerDefinition['chromeDevtoolsRelay'] | undefined {
  return value === 'off' || value === 'prefer' || value === 'require' ? value : undefined;
}

// A generated CLI embeds its definition, so the policy must survive here or
// a `required` configuration silently becomes `optional` in the artifact.
function getVaultEncryptionPolicy(value: unknown): VaultEncryptionPolicy | undefined {
  if (value === undefined) return undefined;
  const parsed = VaultEncryptionPolicySchema.safeParse(value);
  if (!parsed.success) throw new Error("oauthVaultEncryption must be 'optional' or 'required'.");
  return parsed.data;
}

function stringFromAliases(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
