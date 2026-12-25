import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from '@iarna/toml';
import { buildHeaders } from '../../config-normalize.js';
import type { ImportKind, RawEntry } from '../../config-schema.js';
import { RawEntrySchema, stringEntries } from '../../config-schema.js';
import { pathExistsAsync } from '../path-discovery.js';
import { normalizeProjectPath, pathsEqual } from './paths-utils.js';
import { isRecord, parseJsonBuffer } from './shared.js';

interface ReadExternalEntryOptions {
  readonly projectRoot?: string;
  readonly importKind?: ImportKind;
}

export async function readExternalEntries(
  filePath: string,
  options: ReadExternalEntryOptions = {}
): Promise<Map<string, RawEntry> | null> {
  if (!(await pathExistsAsync(filePath))) {
    return null;
  }

  const buffer = await fs.readFile(filePath, 'utf8');
  if (!buffer.trim()) {
    return new Map<string, RawEntry>();
  }

  try {
    if (filePath.endsWith('.toml')) {
      const parsed = parseToml(buffer.replace(/^\uFEFF/, '')) as Record<string, unknown>;
      return extractFromCodexConfig(parsed);
    }

    const parsed = parseJsonBuffer(buffer);
    return extractFromMcpJson(parsed, options, filePath);
  } catch (error) {
    if (shouldIgnoreParseError(error)) {
      return new Map<string, RawEntry>();
    }
    throw error;
  }
}

function extractFromMcpJson(raw: unknown, options: ReadExternalEntryOptions, filePath?: string): Map<string, RawEntry> {
  const map = new Map<string, RawEntry>();
  if (!isRecord(raw)) {
    return map;
  }

  const { importKind, projectRoot } = options;
  const keys = importKind === 'opencode' ? ['mcp'] : ['mcpServers', 'servers', 'mcp'];
  const containers = keys.map((key) => raw[key]).filter(isRecord);
  if (!containers.length && allowsRootEntries(importKind, filePath)) containers.push(raw);
  for (const container of containers) addEntriesFromContainer(container, map);
  if (projectRoot && isRecord(raw.projects)) {
    const target = normalizeProjectPath(projectRoot);
    for (const [key, project] of Object.entries(raw.projects)) {
      if (isRecord(project) && isRecord(project.mcpServers) && pathsEqual(normalizeProjectPath(key), target))
        addEntriesFromContainer(project.mcpServers, map);
    }
  }
  return map;
}

function allowsRootEntries(kind: ImportKind | undefined, filePath?: string): boolean {
  if (kind === 'opencode') return false;
  if (kind !== 'claude-code' || !filePath) return true;
  // Only legacy Claude files allow top-level servers. Settings files contain unrelated objects.
  const normalized = path.normalize(filePath);
  return normalized.endsWith('.claude.json') || normalized.endsWith(`${path.sep}.claude${path.sep}mcp.json`);
}

function extractFromCodexConfig(raw: Record<string, unknown>): Map<string, RawEntry> {
  const map = new Map<string, RawEntry>();
  const serversRaw = raw.mcp_servers;
  if (!serversRaw || typeof serversRaw !== 'object') {
    return map;
  }

  for (const [name, value] of Object.entries(serversRaw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const record = value as Record<string, unknown>;
    const entry = convertExternalEntry({
      ...record,
      bearerTokenEnv: record.bearerTokenEnv ?? record.bearer_token_env ?? record.bearer_token_env_var,
    });
    if (entry) {
      const httpHeaders = stringEntries(record.http_headers);
      const envHttpHeaders = stringEntries(record.env_http_headers);
      if (httpHeaders) entry.httpHeaders = httpHeaders;
      if (envHttpHeaders) entry.envHttpHeaders = envHttpHeaders;
      map.set(name, entry);
    }
  }

  return map;
}

function convertExternalEntry(value: Record<string, unknown>): RawEntry | null {
  const result: Record<string, unknown> = {};

  if (typeof value.description === 'string') {
    result.description = value.description;
  }

  const env = asStringRecord(value.env);
  if (env) {
    result.env = env;
  }

  const bearerTokenEnv = asString(value.bearerTokenEnv ?? value.bearer_token_env);
  if (bearerTokenEnv) result.bearerTokenEnv = bearerTokenEnv;
  const headers = buildHeaders(
    asStringRecord(value.headers),
    asString(value.bearerToken ?? value.bearer_token),
    bearerTokenEnv
  );
  if (headers) {
    result.headers = headers;
  }

  const auth = asString(value.auth);
  if (auth) {
    result.auth = auth;
  }

  const tokenCacheDir = asString(value.tokenCacheDir ?? value.token_cache_dir ?? value.token_cacheDir);
  if (tokenCacheDir) {
    result.tokenCacheDir = tokenCacheDir;
  }

  copyString(value, result, 'clientName', 'client_name');
  copyString(value, result, 'protocolVersion', 'protocol_version');
  copyString(value, result, 'oauthClientId', 'oauth_client_id');
  copyString(value, result, 'oauthClientSecret', 'oauth_client_secret');
  copyString(value, result, 'oauthClientSecretEnv', 'oauth_client_secret_env');
  copyString(value, result, 'oauthTokenEndpointAuthMethod', 'oauth_token_endpoint_auth_method');
  copyString(value, result, 'oauthClientMetadataUrl', 'oauth_client_metadata_url');
  copyString(value, result, 'httpFetch', 'http_fetch');

  const refresh = asRefresh(value.refresh);
  if (refresh) {
    result.refresh = refresh;
  }

  const url = asString(value.baseUrl ?? value.base_url ?? value.url ?? value.serverUrl ?? value.server_url);
  if (url) {
    result.baseUrl = url;
  }

  const commandValue = value.command ?? value.executable;
  if (Array.isArray(commandValue) && commandValue.every((item) => typeof item === 'string')) {
    result.command = commandValue;
  } else if (typeof commandValue === 'string') {
    result.command = commandValue;
  }

  if (Array.isArray(value.args) && value.args.every((item) => typeof item === 'string')) {
    result.args = value.args;
  }

  const hasHttpTarget = typeof result.baseUrl === 'string';
  const hasCommandTarget =
    typeof result.command === 'string' || (Array.isArray(result.command) && result.command.length > 0);
  if (!hasHttpTarget && !hasCommandTarget) {
    return null;
  }

  const parsed = RawEntrySchema.safeParse(result);
  return parsed.success ? parsed.data : null;
}

function asRefresh(value: unknown): RawEntry['refresh'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  copyString(record, result, 'tokenEndpoint', 'token_endpoint');
  copyString(record, result, 'clientIdEnv', 'client_id_env');
  copyString(record, result, 'clientSecretEnv', 'client_secret_env');
  copyString(record, result, 'clientAuthMethod', 'client_auth_method');
  copyString(record, result, 'accessTokenEnv', 'access_token_env');
  const refreshSkewSeconds = record.refreshSkewSeconds ?? record.refresh_skew_seconds;
  if (typeof refreshSkewSeconds === 'number' && Number.isInteger(refreshSkewSeconds) && refreshSkewSeconds >= 0) {
    result.refreshSkewSeconds = refreshSkewSeconds;
  }
  return Object.keys(result).length > 0 ? (result as RawEntry['refresh']) : undefined;
}

function copyString(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  camel: string,
  snake: string
): void {
  const value = asString(source[camel] ?? source[snake]);
  if (value) {
    target[camel] = value;
  }
}

function addEntriesFromContainer(container: Record<string, unknown>, target: Map<string, RawEntry>): void {
  for (const [name, value] of Object.entries(container)) {
    if (!isRecord(value)) {
      continue;
    }
    if (target.has(name)) {
      continue;
    }
    const entry = convertExternalEntry(value);
    if (entry) {
      target.set(name, entry);
    }
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asStringRecord(input: unknown): Record<string, string> | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'string') {
      record[key] = value;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      record[key] = String(value);
    }
  }
  return Object.keys(record).length > 0 ? record : undefined;
}

function shouldIgnoreParseError(error: unknown): boolean {
  if (error instanceof SyntaxError) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  return 'fromTOML' in error;
}
