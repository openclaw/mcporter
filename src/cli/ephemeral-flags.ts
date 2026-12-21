import type { EphemeralServerSpec } from './adhoc-server.js';
import { CliUsageError } from './errors.js';

const VALUE_FLAGS = new Map<string, Exclude<keyof EphemeralServerSpec, 'allowInsecureHttp'>>([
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
    const separator = raw.indexOf('=');
    const flag = separator < 0 ? raw : raw.slice(0, separator);
    const key = VALUE_FLAGS.get(flag);
    if (!key) {
      index++;
      continue;
    }
    spec ??= {};
    const value = separator < 0 ? args[index + 1] : raw.slice(separator + 1);
    if (key === 'env' || key === 'headers') {
      const equals = value?.indexOf('=') ?? -1;
      if (!value || equals < 1) throw new CliUsageError(`Flag '${flag}' requires KEY=value.`);
      (spec[key] ??= {})[value.slice(0, equals)] = value.slice(equals + 1);
    } else {
      if (!value) throw new CliUsageError(`Flag '${flag}' requires a value.`);
      if (key === 'stdioArgs') (spec.stdioArgs ??= []).push(value);
      else spec[key] = value;
    }
    args.splice(index, separator < 0 ? 2 : 1);
  }
  return spec;
}
