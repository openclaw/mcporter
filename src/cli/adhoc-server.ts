import fs from 'node:fs/promises';
import path from 'node:path';
import type { CommandSpec, ServerDefinition } from '../config.js';
import { ensureHttpAcceptHeader } from '../config-normalize.js';
import { isRecord } from '../config/imports/shared.js';
import { expandHome } from '../env.js';
import { withFileLock, writeTextFileAtomic } from '../fs-json.js';
import { canonicalKeepAliveName, resolveLifecycle } from '../lifecycle.js';
import { toAsciiSlug } from './ascii-slug.js';
import { CliUsageError } from './errors.js';

export interface EphemeralServerSpec {
  name?: string;
  httpUrl?: string;
  allowInsecureHttp?: boolean;
  stdioCommand?: string;
  stdioArgs?: string[];
  cwd?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  description?: string;
  persistPath?: string;
}

export interface EphemeralServerResolution {
  definition: ServerDefinition;
  name: string;
  persistedEntry: Record<string, unknown>;
}

const TEMP_SOURCE = { kind: 'local', path: '<adhoc>' } as const;

export function resolveEphemeralServer(spec: EphemeralServerSpec): EphemeralServerResolution {
  let command: CommandSpec;
  let inferredName: string;
  const persistedEntry: Record<string, unknown> = {};
  if (spec.httpUrl) {
    if (spec.stdioCommand) {
      throw new CliUsageError('Cannot combine --http-url and --stdio in the same ad-hoc server.');
    }
    const url = new URL(spec.httpUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new CliUsageError(`Unsupported protocol '${url.protocol}' for --http-url.`);
    }
    if (url.protocol === 'http:' && !spec.allowInsecureHttp) {
      throw new CliUsageError('HTTP endpoints require --allow-http to confirm insecure usage.');
    }
    command = { kind: 'http', url, headers: ensureHttpAcceptHeader(spec.headers) };
    inferredName = inferNameFromUrl(url);
    persistedEntry.baseUrl = url.href;
  } else if (spec.stdioCommand) {
    const parts = splitCommandLine(spec.stdioCommand);
    const [binary, ...rest] = parts;
    if (!binary) throw new CliUsageError('--stdio requires a non-empty command.');
    const args = rest.concat(spec.stdioArgs ?? []);
    command = { kind: 'stdio', command: binary, args, cwd: spec.cwd ? path.resolve(spec.cwd) : process.cwd() };
    inferredName = inferNameFromCommand(parts);
    persistedEntry.command = binary;
    if (args.length) persistedEntry.args = args;
  } else {
    throw new CliUsageError('Ad-hoc servers require either --http-url or --stdio.');
  }

  const name = normalizeEphemeralName(spec.name ?? canonicalKeepAliveName(command) ?? inferredName);
  const lifecycle = resolveLifecycle(name, undefined, command);
  const env = spec.env && Object.keys(spec.env).length ? spec.env : undefined;
  const definition = { name, description: spec.description, command, env, source: TEMP_SOURCE, lifecycle };
  if (spec.description) persistedEntry.description = spec.description;
  if (env) persistedEntry.env = env;
  if (command.kind === 'http' && spec.headers && Object.keys(spec.headers).length)
    persistedEntry.headers = spec.headers;
  if (lifecycle)
    persistedEntry.lifecycle =
      lifecycle.mode === 'keep-alive' && lifecycle.idleTimeoutMs !== undefined ? lifecycle : lifecycle.mode;
  if (command.kind === 'stdio' && spec.cwd) persistedEntry.cwd = spec.cwd;
  return { definition, name, persistedEntry };
}

export async function persistEphemeralServer(resolution: EphemeralServerResolution, rawPath: string): Promise<void> {
  const resolvedPath = path.resolve(expandHome(rawPath));
  await withFileLock(resolvedPath, async () => {
    let existing: Record<string, unknown>;
    try {
      const buffer = await fs.readFile(resolvedPath, 'utf8');
      const parsed: unknown = JSON.parse(buffer);
      if (!isRecord(parsed)) throw new Error('Persistence destination must be a JSON object.');
      existing = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      existing = { mcpServers: {} };
    }

    const servers = existing.mcpServers === undefined ? {} : existing.mcpServers;
    if (!isRecord(servers)) throw new Error('Persistence destination mcpServers must be a JSON object.');
    existing.mcpServers = servers;
    servers[resolution.name] = resolution.persistedEntry;

    const serialized = `${JSON.stringify(existing, null, 2)}\n`;
    await writeTextFileAtomic(resolvedPath, serialized);
  });
}

function inferNameFromUrl(url: URL): string {
  const host = url.hostname.replace(/^www\./, '');
  const pathSegments = url.pathname.split('/').filter(Boolean);
  if (pathSegments.length === 0) {
    return host;
  }
  return `${host}-${pathSegments[pathSegments.length - 1]}`;
}

function inferNameFromCommand(parts: string[]): string {
  const wrapperPackage = inferPackageFromWrapper(parts);
  if (wrapperPackage) {
    return wrapperPackage;
  }
  const executable = path.basename(parts[0] ?? 'command');
  if (parts.length === 1) {
    return executable;
  }
  const script = parts.find((segment) => segment.endsWith('.ts') || segment.endsWith('.js'));
  if (script) {
    return `${executable}-${path.basename(script, path.extname(script))}`;
  }
  const fallback = parts[1] ?? 'tool';
  return `${executable}-${fallback}`;
}

function inferPackageFromWrapper(parts: string[]): string | undefined {
  if (parts.length < 2) {
    return undefined;
  }
  const executable = path.basename(parts[0] ?? '');
  if (executable !== 'npx') {
    return undefined;
  }
  for (let index = 1; index < parts.length; index += 1) {
    const token = parts[index];
    if (!token) {
      continue;
    }
    if (token === '--') {
      break;
    }
    if (token.startsWith('-')) {
      continue;
    }
    return stripPackageVersion(token);
  }
  return undefined;
}

function stripPackageVersion(token: string): string {
  const versionAt = token.indexOf('@', 1);
  return versionAt === -1 ? token : token.slice(0, versionAt);
}

function normalizeEphemeralName(value: string): string {
  const name = toAsciiSlug(value);
  if (!name) {
    throw new CliUsageError('Ad-hoc server name must contain at least one letter or digit.');
  }
  return name;
}

export function splitCommandLine(input: string): string[] {
  const result: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  // A quoted empty token is a real argument. Dropping it promotes the next token.
  let hasQuotedSegment = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input.charAt(i);
    if (char === "'" && !inDouble) {
      hasQuotedSegment = true;
      inSingle = !inSingle;
      continue;
    }
    if (char === '"' && !inSingle) {
      hasQuotedSegment = true;
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(char)) {
      if (current !== '' || hasQuotedSegment) {
        result.push(current);
        current = '';
        hasQuotedSegment = false;
      }
      continue;
    }
    if (char === '\\' && !inSingle && i + 1 < input.length) {
      const next = input.charAt(i + 1);
      if (inDouble && next !== '"' && next !== '\\' && next !== '$') {
        current += char;
        continue;
      }
      current += next;
      i += 1;
      continue;
    }
    current += char;
  }

  if (inSingle || inDouble) {
    throw new CliUsageError('Unterminated quote in --stdio command.');
  }
  if (current !== '' || hasQuotedSegment) {
    result.push(current);
  }
  return result;
}
