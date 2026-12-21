import type { ServerDefinition } from '../config.js';
import { resolveChromeDevtoolsAutoConnectCommand } from '../chrome-devtools-command.js';
import { raceWithTimeout, resolveCommandArgument, resolveCommandArguments } from '../runtime/utils.js';
import { resolveChromeDevtoolsRelayEnvironment } from '../chrome-devtools-relay.js';
import { CliUsageError } from './errors.js';
const DEFAULT_LIST_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
// Five discoveries and a probe can each take 30s, plus 45s daemon readiness
// and MCP initialization/dispatch. Keep the outer deadline above that total.
const DEFAULT_CHROME_TIMEOUT_MS = 300_000;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;

export const STDOUT_FLUSH_TIMEOUT_MS = 2000;

export function parsePositiveInteger(raw: string | undefined): number | undefined {
  if (!raw || !POSITIVE_INTEGER_PATTERN.test(raw)) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function resolveListTimeout(override?: number, definition?: ServerDefinition): number {
  return (
    override ??
    parsePositiveInteger(process.env.MCPORTER_LIST_TIMEOUT) ??
    defaultServerTimeout(DEFAULT_LIST_TIMEOUT_MS, definition)
  );
}

export function resolveCallTimeout(override?: number): number {
  return resolveServerCallTimeout(override);
}

export function resolveServerCallTimeout(override?: number, definition?: ServerDefinition, server?: string): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override;
  const timeout = parsePositiveInteger(process.env.MCPORTER_CALL_TIMEOUT);
  if (timeout !== undefined) return timeout;
  // The daemon-only runtime intentionally has no definitions; it admits this canonical alias directly.
  if (!definition && server === 'chrome-devtools') return DEFAULT_CHROME_TIMEOUT_MS;
  return defaultServerTimeout(DEFAULT_CALL_TIMEOUT_MS, definition);
}

function defaultServerTimeout(fallback: number, definition?: ServerDefinition): number {
  if (definition?.command.kind !== 'stdio') return fallback;
  try {
    const env = resolveChromeDevtoolsRelayEnvironment(definition.env);
    const command = resolveCommandArgument(definition.command.command, env);
    const args = resolveCommandArguments(definition.command.args, env);
    return resolveChromeDevtoolsAutoConnectCommand(command, args).enabled ? DEFAULT_CHROME_TIMEOUT_MS : fallback;
  } catch {
    // Let the server operation report unresolved configuration without aborting a multi-server list.
    return fallback;
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  return raceWithTimeout(promise, timeoutMs);
}

export function consumeTimeoutFlag(args: string[], index: number, options?: { missingValueMessage?: string }): number {
  const missingValueMessage = options?.missingValueMessage ?? `Flag '--timeout' requires a value.`;
  const value = args[index + 1];
  if (!value) {
    throw new CliUsageError(missingValueMessage);
  }
  const parsed = parsePositiveInteger(value);
  if (parsed === undefined) {
    throw new CliUsageError(`--timeout must be a positive integer (milliseconds).`);
  }
  args.splice(index, 2);
  return parsed;
}
