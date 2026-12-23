import { HELP_FLAGS, VERSION_FLAGS } from './flag-utils.js';
import { EPHEMERAL_FLAGS } from './ephemeral-flags.js';

export const GLOBAL_FLAGS = ['--config', '--root', '--log-level', '--oauth-timeout'];

export const CONFIG_STRING_OPTIONS = [
  ['--url', 'url'],
  ['--command', 'command'],
  ['--stdio', 'stdio'],
  ['--description', 'description'],
  ['--bearer-token-env', 'bearerTokenEnv'],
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

interface CommandOptions {
  values?: string[];
  switches?: string[];
  optional?: string[];
  target?: string;
  targetFlags?: string[];
  min?: number;
  max?: number;
  targetWhen?: string[];
  required?: string[];
}

const adHoc = [...EPHEMERAL_FLAGS.keys(), '--output'];
const transports = ['--stdio', '--http-url', '--sse'];
export const CALL_TARGET_FLAGS = [...transports, '--server', '--mcp'];
const common = ['--allow-http', '--insecure', '--yes'];
const auth = {
  values: [...adHoc, '--browser'],
  switches: [...common, '--no-browser', '--reset', '--json'],
  target: '<server | url>',
  targetFlags: transports,
};
const logging = { values: ['--log-file', '--log-servers'], switches: ['--foreground', '--log'] };
const session = { values: ['--server'], target: '<session-name> [--server <name>] [-- <command-to-run>]' };
const generator = ['--runtime', '--timeout'];

export const COMMAND_OPTIONS: Record<string, CommandOptions> = {
  list: {
    values: [...adHoc, '--timeout'],
    switches: [
      ...common,
      '--json',
      '--schema',
      '--all-parameters',
      '--verbose',
      '--sources',
      '--brief',
      '--signatures',
      '--quiet',
      '--exit-code',
      '--status',
      '--no-oauth',
    ],
    target: '<server>',
    targetWhen: ['--brief', '--signatures', '--allow-http', '--insecure', ...EPHEMERAL_FLAGS.keys()],
    targetFlags: transports,
  },
  call: {
    values: [...adHoc, '--timeout', '--server', '--mcp', '--tool', '--save-images', '--args', '--params', '--json'],
    switches: [...common, '--tail-log', '--no-oauth', '--raw', '--raw-strings', '--no-coerce'],
    target: '<server.tool | url>',
    targetFlags: CALL_TARGET_FLAGS,
    max: Infinity,
  },
  auth,
  resource: { values: ['--output'], switches: ['--json', '--raw', '--no-oauth'], target: '<server> [uri]', max: 2 },
  'vault set': {
    values: ['--tokens-file'],
    switches: ['--stdin'],
    required: ['--tokens-file', '--stdin'],
    target: '<server> (--tokens-file <path> | --stdin)',
  },
  'vault clear': { target: '<server>' },
  record: session,
  replay: session,
  'generate-cli': {
    values: [
      ...generator,
      '--server',
      '--command',
      '--from',
      '--name',
      '--description',
      '--output',
      '--bundler',
      '--include-tools',
      '--exclude-tools',
    ],
    switches: ['--dry-run', '--minify', '--no-minify'],
    optional: ['--bundle', '--compile'],
    target: '<server | command | url> or --from <artifact>',
    targetFlags: ['--server', '--command', '--from'],
  },
  'inspect-cli': { values: ['--output', '--format'], switches: ['--json'], target: '<artifact> [--json]' },
  'emit-ts': {
    values: [...generator, '--mode', '--out', '--types-out', '--output'],
    switches: ['--include-optional', '--all-parameters', '--json'],
    required: ['--out'],
    target: '<server> --out <file>',
  },
  'config list': { values: ['--source'], switches: ['--json'], max: 1 },
  'config get': { switches: ['--json'], target: '<name>' },
  'config add': {
    values: [
      ...CONFIG_STRING_OPTIONS.map(([flag]) => flag),
      '--transport',
      '--arg',
      '--args',
      '--env',
      '--header',
      '--oauth-requested-scope',
      '--scope',
    ],
    switches: ['--dry-run'],
    target: '<name> [target]',
    min: 2,
    max: 2,
    targetFlags: ['--command', '--stdio', '--url', '--copy-from'],
  },
  'config remove': { target: '<name>' },
  'config import': { values: ['--path', '--filter'], switches: ['--copy', '--json'], target: '<kind>' },
  'config login': auth,
  'config logout': { target: '<name>' },
  'config doctor': {},
  'daemon start': logging,
  'daemon restart': logging,
  'daemon status': { switches: ['--json'] },
  'daemon stop': {},
  'daemon migrate': { switches: ['--stop-legacy', '--confirmed-drained'] },
  serve: { values: ['--http', '--host', '--allow-host', '--servers'], switches: ['--stdio'] },
};

export function registeredFlags(command: string): string[] {
  const spec = COMMAND_OPTIONS[command];
  return [
    ...GLOBAL_FLAGS,
    ...VERSION_FLAGS,
    ...HELP_FLAGS,
    ...(spec?.values ?? []),
    ...(spec?.optional ?? []),
    ...(spec?.switches ?? []),
  ];
}
