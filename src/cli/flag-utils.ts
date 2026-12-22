import { CliUsageError } from './errors.js';

export const VERSION_FLAGS = ['--version', '-v', '-V'];
export const HELP_FLAGS = ['--help', '-h'];

export function isOptionToken(token: string, registered: readonly (string | undefined)[] = VERSION_FLAGS): boolean {
  if (token === '--' || /^--[A-Za-z][A-Za-z0-9-]*(=.*)?$/.test(token)) return true;
  const name = token.split('=', 1)[0]!;
  return HELP_FLAGS.includes(name) || registered.includes(name);
}

export type FlagMap = Partial<Record<string, string>>;

export function beforeSeparator(args: readonly string[]): string[] {
  const end = args.indexOf('--');
  return end < 0 ? [...args] : args.slice(0, end);
}

export function readOption(args: readonly string[], index: number) {
  const token = args[index] ?? '';
  const equals = token.startsWith('--') ? token.indexOf('=', 3) : -1;
  return equals < 0
    ? { flag: token, value: args[index + 1], width: 2 }
    : { flag: token.slice(0, equals), value: token.slice(equals + 1), width: 1 };
}

export function extractFlags(args: string[], keys: readonly string[]): FlagMap {
  const flags: FlagMap = {};
  for (let index = 0; index < args.length;) {
    const { flag, value, width } = readOption(args, index);
    if (flag === '--') break;
    if (!keys.includes(flag)) {
      index++;
      continue;
    }
    flags[flag] = expectValue(flag, value, width, [...VERSION_FLAGS, ...keys]);
    args.splice(index, width);
  }
  return flags;
}

const valueLabels: Record<string, string> = {
  '--server': 'a server name',
  '--http': 'a port',
  '--tokens-file': 'a path',
  '--out': 'a path',
  '--types-out': 'a path',
  '--save-images': 'a directory path',
};

export function expectValue(
  flag: string,
  value: string | undefined,
  width = 2,
  registered?: readonly (string | undefined)[]
): string {
  if (!value?.trim() || (width === 2 && isOptionToken(value, registered))) {
    const label = valueLabels[flag] ?? 'a value';
    throw new CliUsageError(`Flag '${flag}' requires ${label}. Use ${flag}=<value> to pass a literal flag.`);
  }
  return value;
}

export function takeTarget(args: string[]): string | undefined {
  if (args[0] === '--') args.shift();
  return args.shift();
}

export function consumeMatchingTokens(args: string[], predicate: (token: string) => boolean): boolean {
  let found = false;
  for (let index = beforeSeparator(args).length - 1; index >= 0; index -= 1) {
    const token = args[index];
    if (token && predicate(token)) {
      args.splice(index, 1);
      found = true;
    }
  }
  return found;
}
