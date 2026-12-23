import { expectValue, readOption } from './flag-utils.js';
import type { EphemeralServerSpec } from './adhoc-server.js';
import { CliUsageError } from './errors.js';

export const EPHEMERAL_FLAGS = new Map<string, Exclude<keyof EphemeralServerSpec, 'allowInsecureHttp'>>([
  ['--http-url', 'httpUrl'],
  ['--sse', 'httpUrl'],
  ['--stdio', 'stdioCommand'],
  ['--stdio-arg', 'stdioArgs'],
  ['--env', 'env'],
  ['--header', 'headers'],
  ['--cwd', 'cwd'],
  ['--name', 'name'],
  ['--description', 'description'],
  ['--persist', 'persistPath'],
]);

export function extractEphemeralServerFlags(args: string[]): EphemeralServerSpec | undefined {
  let spec: EphemeralServerSpec | undefined;
  for (let index = 0; index < args.length;) {
    const raw = args[index] ?? '';
    if (raw === '--') break;
    if (raw === '--allow-http' || raw === '--insecure') {
      (spec ??= {}).allowInsecureHttp = true;
      args.splice(index, 1);
      continue;
    }
    const { flag, value: rawValue, width } = readOption(args, index);
    const key = EPHEMERAL_FLAGS.get(flag);
    if (!key) {
      index++;
      continue;
    }
    spec ??= {};
    const value = expectValue(flag, rawValue, width);
    if (key === 'env' || key === 'headers') {
      const equals = value.indexOf('=');
      if (equals < 1) throw new CliUsageError(`Flag '${flag}' requires KEY=value.`);
      (spec[key] ??= {})[value.slice(0, equals)] = value.slice(equals + 1);
    } else {
      if (key === 'stdioArgs') (spec.stdioArgs ??= []).push(value);
      else spec[key] = value;
    }
    args.splice(index, width);
  }
  return spec;
}
