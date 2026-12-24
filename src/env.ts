import os from 'node:os';
import path from 'node:path';

const ENV_DEFAULT_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-|:|-)?([^}]*)\}$/;
const ENV_INTERPOLATION_PATTERN = /\\?\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;
const UNSUPPORTED_BRACED_ENV_PATTERN = /\$\{env:[^}]*\}/;
const UNSUPPORTED_BRACED_ENV_PATTERN_GLOBAL = /\$\{env:[^}]*\}/g;
const ENV_DIRECT_PREFIX = '$env:';

export function expandHome(input: string, home = os.homedir()): string {
  if (!input.startsWith('~')) {
    return input;
  }
  if (input === '~') {
    return home;
  }
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(home, input.slice(2));
  }
  return input;
}

export function resolveEnvValue(raw: unknown, env: NodeJS.ProcessEnv = process.env): string {
  if (typeof raw !== 'string') {
    return String(raw);
  }
  rejectUnsupportedBracedEnvPlaceholder(raw);

  const match = ENV_DEFAULT_PATTERN.exec(raw);
  if (match) {
    return env[match[1]!] || match[2] || '';
  }

  return resolveEnvPlaceholders(raw, env);
}

export function resolveEnvPlaceholders(value: string, env: NodeJS.ProcessEnv = process.env): string {
  rejectUnsupportedBracedEnvPlaceholder(value);

  if (value.startsWith(ENV_DIRECT_PREFIX)) {
    const envName = value.slice(ENV_DIRECT_PREFIX.length);
    const envValue = env[envName];
    if (envValue === undefined) {
      throw new Error(`Environment variable '${envName}' is required for MCP header substitution.`);
    }
    return envValue;
  }

  const missing = new Set<string>();
  const replaced = value.replace(ENV_INTERPOLATION_PATTERN, (placeholder, envName: string, fallback?: string) => {
    const envValue = env[envName];
    if (envValue !== undefined && envValue !== '') {
      return envValue;
    }
    if (fallback !== undefined) {
      return fallback;
    }
    if (envValue === undefined) {
      missing.add(envName);
      return placeholder;
    }
    return envValue;
  });

  if (missing.size > 0) {
    const names = [...missing].toSorted().join(', ');
    throw new Error(`Environment variable(s) ${names} must be set for MCP header substitution.`);
  }

  return replaced;
}

export function hasEnvPlaceholder(value: string): boolean {
  if (value.startsWith(ENV_DIRECT_PREFIX) || UNSUPPORTED_BRACED_ENV_PATTERN.test(value)) {
    return true;
  }
  ENV_INTERPOLATION_PATTERN.lastIndex = 0;
  const matched = ENV_INTERPOLATION_PATTERN.test(value);
  ENV_INTERPOLATION_PATTERN.lastIndex = 0;
  return matched;
}

export function resolveEnvDefaults(value: string): string {
  if (value.startsWith(ENV_DIRECT_PREFIX) || UNSUPPORTED_BRACED_ENV_PATTERN.test(value)) {
    return '';
  }
  return value.replace(
    ENV_INTERPOLATION_PATTERN,
    (_placeholder, _envName: string, fallback?: string) => fallback ?? ''
  );
}

export function canResolveToEmpty(value: string): boolean {
  return resolveEnvDefaults(value).length === 0;
}

export function maskEnvPlaceholders(value: string, replacement: string): string {
  if (value.startsWith(ENV_DIRECT_PREFIX)) {
    return replacement;
  }
  return value
    .replace(UNSUPPORTED_BRACED_ENV_PATTERN_GLOBAL, replacement)
    .replace(ENV_INTERPOLATION_PATTERN, replacement);
}

function rejectUnsupportedBracedEnvPlaceholder(value: string): void {
  const unsupported = UNSUPPORTED_BRACED_ENV_PATTERN.exec(value)?.[0];
  if (!unsupported) {
    return;
  }
  throw new Error(
    `Unsupported environment placeholder '${unsupported}'. Use '\${VAR}', '\${VAR:-fallback}', or whole-value '$env:VAR'.`
  );
}
