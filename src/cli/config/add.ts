import path from 'node:path';
import { OAuthRequestedScopeSchema } from '../../config-schema.js';
import type { LoadConfigOptions, RawEntry, ImportKind } from '../../config.js';
import { pathsForImport, readExternalEntries } from '../../config-imports.js';
import { expandHome } from '../../env.js';
import { mcporterDir } from '../../paths.js';
import { CliUsageError } from '../errors.js';
import { updateServers } from './shared.js';
import type { ConfigCliOptions } from './types.js';

const stringOptions = [
  ['--url', 'url'],
  ['--command', 'command'],
  ['--stdio', 'stdio'],
  ['--description', 'description'],
  ['--token-cache-dir', 'tokenCacheDir'],
  ['--client-name', 'clientName'],
  ['--oauth-client-id', 'oauthClientId'],
  ['--oauth-client-secret-env', 'oauthClientSecretEnv'],
  ['--oauth-token-endpoint-auth-method', 'oauthTokenEndpointAuthMethod'],
  ['--oauth-redirect-url', 'oauthRedirectUrl'],
  ['--oauth-callback-listen', 'oauthCallbackListen'],
  ['--auth', 'auth'],
  ['--copy-from', 'copyFrom'],
  ['--persist', 'persistPath'],
] as const;

type StringFlag = (typeof stringOptions)[number][1];
const stringFlags = new Map<string, StringFlag>(stringOptions);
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
  const name = args.shift();
  if (!name) {
    throw new CliUsageError('Usage: mcporter config add <name> [target]');
  }
  let positionalTarget: string | undefined;
  if (args[0] && !args[0].startsWith('--')) {
    positionalTarget = args.shift();
  }
  const flags = extractAddFlags(args);

  const targetPath = resolveWriteTarget(flags, options.loadOptions);

  const baseEntry = await resolveBaseEntry(flags.copyFrom, options.loadOptions);
  const entry: RawEntry = { ...baseEntry };

  applyTargetToEntry(entry, positionalTarget, flags);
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
    const token = args[index];
    if (token === '--') {
      flags.args.push(...args.splice(index).slice(1));
      break;
    }
    if (token === '--dry-run') {
      flags.dryRun = true;
      args.splice(index, 1);
      continue;
    }
    if (token === undefined) break;
    const key = stringFlags.get(token);
    if (key) {
      flags[key] = requireValue(args, index, token);
    } else {
      switch (token) {
        case '--transport':
          flags.transport = parseTransport(requireValue(args, index, token));
          break;
        case '--arg':
        case '--args':
          flags.args.push(requireValue(args, index, token));
          break;
        case '--env':
        case '--header':
          parseKeyValue(requireValue(args, index, token), token === '--env' ? flags.env : flags.headers, token);
          break;
        case '--oauth-requested-scope': {
          const parsed = OAuthRequestedScopeSchema.safeParse(requireValue(args, index, token));
          if (!parsed.success) throw new CliUsageError(`${token}: ${parsed.error.issues[0]?.message}`);
          flags.oauthRequestedScope = parsed.data;
          break;
        }
        case '--scope': {
          const scope = requireValue(args, index, token);
          if (scope !== 'home' && scope !== 'project') {
            throw new CliUsageError('--scope must be either "home" or "project".');
          }
          flags.scope = scope;
          break;
        }
        default:
          index++;
          continue;
      }
    }
    args.splice(index, 2);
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

function requireValue(args: string[], index: number, flagName: string): string {
  const value = args[index + 1];
  if (!value) {
    throw new CliUsageError(`Flag '${flagName}' requires a value.`);
  }
  return value;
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

function applyTargetToEntry(entry: RawEntry, positionalTarget: string | undefined, flags: AddFlags): void {
  if (flags.url) {
    entry.baseUrl = flags.url;
    return;
  }
  if (flags.command) {
    entry.command = flags.command;
  }
  if (flags.stdio) {
    entry.command = flags.stdio;
  }
  if (positionalTarget) {
    if (looksLikeHttp(positionalTarget)) {
      entry.baseUrl = positionalTarget;
    } else {
      entry.command = positionalTarget;
    }
  }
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
    entry.headers = { ...entry.headers, ...flags.headers };
  }
  for (const key of [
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

function looksLikeHttp(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://');
}
