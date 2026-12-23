import { validateHeaderValue } from 'node:http';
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

export function materializeHeaders(definition: ServerDefinition): Record<string, string> | undefined {
  const { command, name, bearerTokenEnv, env = process.env } = definition;
  if (command.kind !== 'http' || (!command.headers && !bearerTokenEnv)) return undefined;

  const resolved: Record<string, string> = {};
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
