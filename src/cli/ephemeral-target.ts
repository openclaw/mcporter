import type { Runtime } from '../runtime.js';
import {
  type EphemeralServerResolution,
  type EphemeralServerSpec,
  persistEphemeralServer,
  resolveEphemeralServer,
  splitCommandLine,
} from './adhoc-server.js';
import { looksLikeHttpUrl, normalizeHttpUrlCandidate } from './http-utils.js';
import { findServerByHttpUrl } from './server-lookup.js';

interface PrepareEphemeralServerTargetOptions {
  runtime: Runtime;
  target?: string;
  ephemeral?: EphemeralServerSpec;
  nameHints?: string[];
  reuseFromSpec?: boolean;
}

export interface PrepareEphemeralServerTargetResult {
  target?: string;
  resolution?: EphemeralServerResolution;
  persistPath?: string;
}

export async function prepareEphemeralServerTarget(
  options: PrepareEphemeralServerTargetOptions
): Promise<PrepareEphemeralServerTargetResult> {
  let target = options.target;
  let spec = options.ephemeral ? { ...options.ephemeral } : undefined;

  const targetUrl = normalizeHttpUrlCandidate(target);
  if (targetUrl) {
    target = findServerByHttpUrl(options.runtime.getDefinitions(), targetUrl) || undefined;
    if (!target && !spec?.httpUrl) spec = { ...spec, httpUrl: targetUrl };
  }

  if (!spec) {
    spec = inferInlineStdioSpec(target);
    if (!spec) return { target };
    target = undefined;
  }
  if (!spec.name) {
    const hint = options.nameHints?.find((value) => value && !looksLikeHttpUrl(value));
    if (hint) spec.name = hint;
  }
  const normalized = normalizeHttpUrlCandidate(spec.httpUrl);
  if (normalized) {
    spec.httpUrl = normalized;
    if (options.reuseFromSpec) {
      const reused = findServerByHttpUrl(options.runtime.getDefinitions(), normalized);
      if (reused) return { target: reused };
    }
  }

  const resolution = resolveEphemeralServer(spec);
  options.runtime.registerDefinition(resolution.definition, { overwrite: true });
  if (spec.persistPath) {
    await persistEphemeralServer(resolution, spec.persistPath);
  }
  const resolvedTarget = target ?? resolution.name;
  return { target: resolvedTarget, resolution, persistPath: spec.persistPath };
}

export async function persistPreparedEphemeralServer(
  runtime: Runtime,
  prepared: PrepareEphemeralServerTargetResult | undefined
): Promise<void> {
  if (!prepared?.resolution || !prepared.persistPath) {
    return;
  }
  let currentDefinition;
  try {
    currentDefinition = runtime.getDefinition(prepared.resolution.name);
  } catch {
    return;
  }
  const persistedEntry = { ...prepared.resolution.persistedEntry };
  if (currentDefinition.auth === 'oauth') {
    persistedEntry.auth = 'oauth';
  }
  await persistEphemeralServer(
    {
      ...prepared.resolution,
      persistedEntry,
    },
    prepared.persistPath
  );
}

function inferInlineStdioSpec(target: string | undefined): EphemeralServerSpec | undefined {
  const trimmed = target?.trim();
  if (!trimmed?.includes(' ') || looksLikeHttpUrl(trimmed)) return undefined;
  try {
    const parts = splitCommandLine(trimmed);
    if (parts.length < 2) {
      return undefined;
    }
    const executable = parts[0]?.split(/[\\/]/).pop();
    if (executable !== 'npx') {
      return undefined;
    }
    return { stdioCommand: trimmed };
  } catch {
    return undefined;
  }
}
