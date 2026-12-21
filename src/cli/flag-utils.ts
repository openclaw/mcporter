import { CliUsageError } from './errors.js';

export type FlagMap = Partial<Record<string, string>>;

export function extractFlags(args: string[], keys: readonly string[]): FlagMap {
  const flags: FlagMap = {};
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === '--') {
      break;
    }
    if (token === undefined || !keys.includes(token)) {
      index += 1;
      continue;
    }
    flags[token] = expectValue(token, args[index + 1]);
    args.splice(index, 2);
  }
  return flags;
}

export function expectValue(flag: string, value: string | undefined): string {
  if (value === undefined) {
    throw new CliUsageError(`Flag '${flag}' requires a value.`);
  }
  return value;
}

export function consumeMatchingTokens(args: string[], predicate: (token: string) => boolean): boolean {
  let found = false;
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const token = args[index];
    if (token && predicate(token)) {
      args.splice(index, 1);
      found = true;
    }
  }
  return found;
}
