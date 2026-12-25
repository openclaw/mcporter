import { validateHeaderName, validateHeaderValue } from 'node:http';
import type { ServerDefinition } from './config-schema.js';
import { resolveEnvPlaceholders } from './env.js';

export class BearerTokenEnvError extends Error {
  constructor(variable: string, server: string, reason: 'missing' | 'invalid') {
    super(
      reason === 'missing'
        ? `Environment variable '${variable}' is required for Authorization on server '${server}'.`
        : `Environment variable '${variable}' contains invalid HTTP header characters for server '${server}'.`
    );
  }
}

export function withoutAuthorization(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const retained = Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'authorization');
  return retained.length ? Object.fromEntries(retained) : undefined;
}

function isSendableHeader(name: string, value: string): boolean {
  try {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    return true;
  } catch {
    return false;
  }
}

// Generated CLIs and the daemon reorder keys, so names that differ only in case need an order of their own.
function sortedEntries(headers: Record<string, string>): [string, string][] {
  return Object.entries(headers).toSorted(([a], [b]) => (a < b ? -1 : 1));
}

// Windows ignores case in variable names, but a merged environment can hold both spellings, the override last.
function readEnv(env: NodeJS.ProcessEnv, variable: string): string | undefined {
  if (process.platform !== 'win32') return Object.hasOwn(env, variable) ? env[variable] : undefined;
  const key = Object.keys(env).findLast((name) => name.toLowerCase() === variable.toLowerCase());
  return key === undefined ? undefined : env[key];
}

// Matches Codex: an unset, blank or invalid entry is skipped instead of stopping the connection.
export function resolveNativeHeaders(definition: ServerDefinition): Record<string, string> {
  const { httpHeaders = {}, envHttpHeaders = {}, env = process.env } = definition;
  const resolved = new Map<string, [name: string, value: string]>();
  const add = (name: string, value: string) => {
    if (isSendableHeader(name, value)) resolved.set(name.toLowerCase(), [name, value]);
  };
  for (const [name, value] of sortedEntries(httpHeaders)) add(name, value);
  for (const [name, variable] of sortedEntries(envHttpHeaders)) {
    const value = readEnv(env, variable);
    if (value?.trim()) add(name, value);
  }
  for (const name of Object.keys(definition.command.kind === 'http' ? (definition.command.headers ?? {}) : {})) {
    resolved.delete(name.toLowerCase());
  }
  if (definition.bearerTokenEnv) resolved.delete('authorization');
  return Object.fromEntries(resolved.values());
}

export function materializeHeaders(definition: ServerDefinition): Record<string, string> | undefined {
  const { command, name, bearerTokenEnv, env = process.env } = definition;
  if (command.kind !== 'http') return undefined;
  const resolved = resolveNativeHeaders(definition);
  if (!command.headers && !bearerTokenEnv && !Object.keys(resolved).length) return undefined;

  for (const [key, value] of Object.entries(command.headers ?? {})) {
    if (bearerTokenEnv && key.toLowerCase() === 'authorization') continue;
    try {
      resolved[key] = resolveEnvPlaceholders(value, env);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to resolve header '${key}' for server '${name}': ${message}`, { cause: error });
    }
  }
  if (bearerTokenEnv) {
    const token = env[bearerTokenEnv];
    if (typeof token !== 'string' || !token.trim()) {
      throw new BearerTokenEnvError(bearerTokenEnv, name, 'missing');
    }
    try {
      validateHeaderValue('Authorization', token);
    } catch {
      throw new BearerTokenEnvError(bearerTokenEnv, name, 'invalid');
    }
    resolved.Authorization = /^Bearer /i.test(token) ? token : `Bearer ${token}`;
  }
  return resolved;
}
