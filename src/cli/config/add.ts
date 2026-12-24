import { expectValue, isOptionToken, readOption } from '../flag-utils.js';
import path from 'node:path';
import { OAuthRequestedScopeSchema } from '../../config-schema.js';
import type { LoadConfigOptions, RawEntry, ImportKind } from '../../config.js';
import { pathsForImport, readExternalEntries } from '../../config-imports.js';
import { isExistingCommandPath, normalizeAuth, normalizeRefresh, parseCommandString } from '../../config-normalize.js';
import {
  canResolveToEmpty,
  expandHome,
  hasEnvPlaceholder,
  maskEnvPlaceholders,
  resolveEnvDefaults,
  resolveEnvPlaceholders,
} from '../../env.js';
import { mcporterDir } from '../../paths.js';
import { withoutAuthorization } from '../../runtime-header-utils.js';
import { CliUsageError } from '../errors.js';
import { updateServers } from './shared.js';
import type { ConfigCliOptions } from './types.js';
import { CONFIG_STRING_OPTIONS } from '../command-options.js';

type StringFlag = (typeof CONFIG_STRING_OPTIONS)[number][1];
const stringFlags = new Map<string, StringFlag>(CONFIG_STRING_OPTIONS);
type AddFlags = Partial<Record<StringFlag, string>> & {
  args: string[];
  env: Record<string, string>;
  headers: Record<string, string>;
  oauthRequestedScope?: string;
  transport?: 'http' | 'sse' | 'stdio';
  scope?: 'home' | 'project';
  dryRun?: boolean;
};

export async function handleAddCommand(options: ConfigCliOptions, args: string[]): Promise<void> {
  const flags = extractAddFlags(args);
  const name = args.shift();
  if (!name) {
    throw new CliUsageError('Usage: mcporter config add <name> [target]');
  }
  const positionalTarget = args.shift();

  const targetPath = resolveWriteTarget(flags, options.loadOptions);

  const baseEntry = await resolveBaseEntry(flags.copyFrom, options.loadOptions);
  const isCopied = baseEntry !== null;
  const entry: RawEntry = { ...baseEntry };

  const switchedToStdio = applyTargetToEntry(entry, positionalTarget, flags, isCopied, path.dirname(targetPath));
  applyFlagsToEntry(entry, flags);
  validateTransportChoice(entry, flags.transport);

  const hasHttpTarget =
    Boolean(entry.baseUrl) ||
    Boolean(entry.base_url) ||
    Boolean(entry.url) ||
    Boolean(entry.serverUrl) ||
    Boolean(entry.server_url);
  const hasCommandTarget = Boolean(entry.command ?? entry.executable);

  if (flags.args.length > 0 && !hasCommandTarget) {
    throw new CliUsageError(
      '--arg/--args requires a stdio command (use --command, --stdio, or provide a positional target).'
    );
  }

  if (!hasHttpTarget && !hasCommandTarget) {
    throw new CliUsageError('Server definitions require either a --url/target or a stdio command.');
  }

  if (switchedToStdio && !hasHttpTarget && hasCommandTarget) {
    validateStdioRefreshableBearerAuth(entry);
  }

  if (flags.dryRun) {
    console.log(JSON.stringify({ [name]: entry }, null, 2));
    console.log('(dry-run) No changes were written.');
    return;
  }

  const configPath = await updateServers(options.loadOptions, targetPath, (servers) => {
    servers[name] = entry;
  });
  console.log(`Added '${name}' to ${configPath}`);
}

export function resolveWriteTarget(
  flags: Pick<AddFlags, 'persistPath' | 'scope'>,
  loadOptions: LoadConfigOptions
): string {
  if (flags.persistPath) {
    return path.resolve(expandHome(flags.persistPath));
  }
  if (flags.scope === 'home') {
    return path.join(mcporterDir('config'), 'mcporter.json');
  }
  if (flags.scope !== 'project' && loadOptions.configPath) {
    return path.resolve(expandHome(loadOptions.configPath));
  }
  return path.resolve(loadOptions.rootDir ?? process.cwd(), 'config', 'mcporter.json');
}

function extractAddFlags(args: string[]): AddFlags {
  const flags: AddFlags = { args: [], env: {}, headers: {} };
  let index = 0;
  while (index < args.length) {
    const { flag: token, value, width } = readOption(args, index);
    if (token === '--') {
      flags.args.push(...args.splice(index).slice(1));
      break;
    }
    if (token === '--dry-run') {
      flags.dryRun = true;
      args.splice(index, 1);
      continue;
    }
    if (!isOptionToken(token)) {
      index++;
      continue;
    }
    const input = expectValue(token, value, width);
    const key = stringFlags.get(token);
    if (key) {
      flags[key] = input;
    } else {
      switch (token) {
        case '--transport':
          flags.transport = parseTransport(input);
          break;
        case '--arg':
        case '--args':
          flags.args.push(input);
          break;
        case '--env':
        case '--header':
          parseKeyValue(input, token === '--env' ? flags.env : flags.headers, token);
          break;
        case '--oauth-requested-scope': {
          const parsed = OAuthRequestedScopeSchema.safeParse(input);
          if (!parsed.success) throw new CliUsageError(`${token}: ${parsed.error.issues[0]?.message}`);
          flags.oauthRequestedScope = parsed.data;
          break;
        }
        case '--scope': {
          const scope = input;
          if (scope !== 'home' && scope !== 'project') {
            throw new CliUsageError('--scope must be either "home" or "project".');
          }
          flags.scope = scope;
          break;
        }
        default:
          throw new CliUsageError(`Unknown config add option '${token}'.`);
      }
    }
    args.splice(index, width);
  }
  return flags;
}

function parseTransport(value: string): 'http' | 'sse' | 'stdio' {
  if (value !== 'http' && value !== 'sse' && value !== 'stdio') {
    throw new CliUsageError("--transport must be one of 'http', 'sse', or 'stdio'.");
  }
  return value;
}

function parseKeyValue(input: string, target: Record<string, string>, flagName: string): void {
  const separator = input.indexOf('=');
  if (separator < 1) {
    throw new CliUsageError(`${flagName} requires KEY=value.`);
  }
  target[input.slice(0, separator)] = input.slice(separator + 1);
}

async function resolveBaseEntry(copyFrom: string | undefined, options: LoadConfigOptions): Promise<RawEntry | null> {
  if (!copyFrom) {
    return null;
  }
  const [kind, ...rest] = copyFrom.split(':');
  const name = rest.join(':');
  if (!kind || !name) {
    throw new CliUsageError("--copy-from requires the format '<import>:<name>'.");
  }
  const rootDir = options.rootDir ?? process.cwd();
  const paths = pathsForImport(kind as ImportKind, rootDir);
  for (const candidate of paths) {
    const resolved = expandHome(candidate);
    const entries = await readExternalEntries(resolved, { projectRoot: rootDir, importKind: kind as ImportKind });
    if (!entries) {
      continue;
    }
    const entry = entries.get(name);
    if (entry) {
      return structuredClone(entry);
    }
  }
  throw new CliUsageError(`Unable to find '${name}' in import '${kind}'.`);
}

function applyTargetToEntry(
  entry: RawEntry,
  positionalTarget: string | undefined,
  flags: AddFlags,
  isCopied: boolean,
  baseDir: string
): boolean {
  const inheritedBaseUrl = entry.baseUrl;
  const hasExplicitUrl = Boolean(flags.url || (positionalTarget && looksLikeHttp(positionalTarget)));
  const explicitCommand = flags.url
    ? undefined
    : positionalTarget && !looksLikeHttp(positionalTarget)
      ? positionalTarget
      : (flags.stdio ?? flags.command);

  if (flags.url) {
    if (isCopied && flags.args.length === 0 && flags.transport !== 'stdio' && !canResolveToEmpty(flags.url)) {
      delete entry.command;
      delete entry.args;
    }
    entry.baseUrl = flags.url;
    return false;
  }

  let switchedToStdio = false;

  if (explicitCommand !== undefined) {
    if (
      isCopied &&
      !hasExplicitUrl &&
      flags.transport !== 'http' &&
      flags.transport !== 'sse' &&
      hasFixedStdioExecutable(explicitCommand, flags.args.length)
    ) {
      if (inheritedBaseUrl) {
        const keepInheritedArgs = canInheritStdioArgs(
          entry,
          inheritedBaseUrl,
          explicitCommand,
          flags.args.length,
          baseDir
        );
        delete entry.baseUrl;
        switchedToStdio = true;
        if (!keepInheritedArgs) {
          delete entry.args;
        }
      }
    }
    entry.command = explicitCommand;
  }

  if (positionalTarget && looksLikeHttp(positionalTarget)) {
    if (
      isCopied &&
      explicitCommand === undefined &&
      flags.args.length === 0 &&
      flags.transport !== 'stdio' &&
      !canResolveToEmpty(positionalTarget)
    ) {
      delete entry.command;
      delete entry.args;
    }
    entry.baseUrl = positionalTarget;
  }

  return switchedToStdio;
}

function applyFlagsToEntry(entry: RawEntry, flags: AddFlags): void {
  if (flags.args.length > 0) {
    entry.args = flags.args;
  }
  if (flags.description) {
    entry.description = flags.description;
  }
  if (Object.keys(flags.env).length > 0) {
    entry.env = { ...entry.env, ...flags.env };
  }
  if (Object.keys(flags.headers).length > 0) {
    if (Object.keys(flags.headers).some((key) => key.toLowerCase() === 'authorization')) delete entry.bearerTokenEnv;
    entry.headers = { ...entry.headers, ...flags.headers };
  }
  if (flags.bearerTokenEnv) entry.headers = withoutAuthorization(entry.headers);
  for (const key of [
    'bearerTokenEnv',
    'tokenCacheDir',
    'clientName',
    'oauthClientId',
    'oauthClientSecretEnv',
    'oauthTokenEndpointAuthMethod',
    'oauthRedirectUrl',
    'oauthCallbackListen',
    'oauthRequestedScope',
    'auth',
  ] as const) {
    if (flags[key]) entry[key] = flags[key];
  }
}

function validateTransportChoice(entry: RawEntry, transport: AddFlags['transport']): void {
  if (!transport) {
    return;
  }
  const isHttp = Boolean(entry.baseUrl ?? entry.url ?? entry.serverUrl);
  const isStdio = Boolean(entry.command ?? entry.args);
  if (transport === 'stdio' && !isStdio) {
    throw new CliUsageError("Transport 'stdio' requires a stdio command.");
  }
  if ((transport === 'http' || transport === 'sse') && !isHttp) {
    throw new CliUsageError(`Transport '${transport}' requires a URL target.`);
  }
}

function hasUsableStdioExecutable(command: string, explicitArgsCount: number): boolean {
  if (command.trim().length === 0) {
    return false;
  }
  if (explicitArgsCount > 0) {
    return true;
  }
  const [executable] = parseCommandString(command);
  return Boolean(executable);
}

const ENV_PLACEHOLDER_SENTINEL = '__MCPORTER_ENV_PLACEHOLDER__';

function hasFixedStdioExecutable(command: string, explicitArgsCount: number): boolean {
  if (!hasUsableStdioExecutable(command, explicitArgsCount)) {
    return false;
  }
  if (explicitArgsCount > 0) {
    return !hasEnvPlaceholder(command);
  }
  const [executable] = parseCommandString(maskEnvPlaceholders(command, ENV_PLACEHOLDER_SENTINEL));
  return Boolean(executable && !executable.includes(ENV_PLACEHOLDER_SENTINEL));
}

function canInheritStdioArgs(
  entry: RawEntry,
  inheritedBaseUrl: string,
  explicitCommand: string,
  explicitArgsCount: number,
  baseDir: string
): boolean {
  if (explicitArgsCount > 0) {
    return false;
  }
  if (typeof entry.command !== 'string' || !hasUsableStdioExecutable(entry.command, 0)) {
    return false;
  }
  if (!canResolveToEmpty(inheritedBaseUrl)) {
    return false;
  }
  return (
    parseCommandString(maskEnvPlaceholders(explicitCommand, ENV_PLACEHOLDER_SENTINEL)).length === 1 ||
    isCommandPathOverride(explicitCommand, baseDir)
  );
}

function isCommandPathOverride(command: string, baseDir: string): boolean {
  if (isExistingCommandPath(command, baseDir)) {
    return true;
  }
  if (!hasEnvPlaceholder(command)) {
    return false;
  }
  if (isExistingCommandPath(resolveEnvDefaults(command), baseDir)) {
    return true;
  }
  try {
    if (isExistingCommandPath(resolveEnvPlaceholders(command), baseDir)) {
      return true;
    }
  } catch {
    // Unset required placeholder at write time; fall back to path shape check.
  }
  const trimmed = command.trim();
  const looksLikePath =
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('~/');
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return (
    looksLikePath &&
    lastSep > 0 &&
    trimmed.slice(0, lastSep).includes(' ') &&
    !/\s(?:-|\/|\.\/|\.\.\/|~\/|[A-Za-z]:[\\/])/.test(trimmed)
  );
}

function validateStdioRefreshableBearerAuth(entry: RawEntry): void {
  const auth = normalizeAuth(entry.auth);
  if (auth !== 'refreshable_bearer') {
    return;
  }
  const refresh = normalizeRefresh(entry.refresh);
  if (!refresh?.accessTokenEnv) {
    throw new CliUsageError(
      "Auth mode 'refreshable_bearer' for stdio servers requires refresh.tokenEndpoint and refresh.accessTokenEnv. Configure them on the source entry or pass --auth to override it."
    );
  }
}

function looksLikeHttp(value: string): boolean {
  return /^https?:\/\//i.test(value);
}
