import { readOption } from './flag-utils.js';
import { extractEphemeralServerFlags } from './ephemeral-flags.js';
import { consumeTextOrJson } from './output-format.js';
import { consumeTimeoutFlag } from './timeouts.js';
import { CliUsageError } from './errors.js';

export function extractListFlags(args: string[]) {
  const ephemeral = extractEphemeralServerFlags(args);
  const format = consumeTextOrJson(args);
  let timeoutMs: number | undefined;
  const switches = new Set<string>();
  for (let index = 0; index < args.length;) {
    const { flag: token } = readOption(args, index);
    if (token === '--') break;
    switch (token) {
      case '--timeout':
        timeoutMs = consumeTimeoutFlag(args, index);
        break;
      case '--schema':
      case '--yes':
      case '--all-parameters':
      case '--verbose':
      case '--sources':
      case '--brief':
      case '--signatures':
      case '--quiet':
      case '--exit-code':
      case '--status':
      case '--no-oauth':
        switches.add(token);
        args.splice(index, 1);
        break;
      default:
        index++;
    }
  }
  const brief = switches.has('--brief') || switches.has('--signatures');
  const statusOnly = switches.has('--status');
  const schema = switches.has('--schema');
  const verbose = switches.has('--verbose');
  const all = switches.has('--all-parameters');
  const quiet = switches.has('--quiet');
  if (brief) {
    const conflicts = [
      format === 'json' && '--json',
      schema && '--schema',
      verbose && '--verbose',
      all && '--all-parameters',
    ].filter(Boolean);
    if (conflicts.length) throw new CliUsageError(`--brief cannot be used with ${conflicts.join(', ')}`);
  }
  if (statusOnly) {
    const conflicts = [brief && '--brief', schema && '--schema', all && '--all-parameters'].filter(Boolean);
    if (conflicts.length) throw new CliUsageError(`--status cannot be used with ${conflicts.join(', ')}`);
  }
  return {
    schema,
    timeoutMs,
    requiredOnly: !all,
    ephemeral,
    format,
    verbose,
    includeSources: switches.has('--sources'),
    brief,
    quiet,
    exitCode: quiet || switches.has('--exit-code'),
    statusOnly,
    disableOAuth: switches.has('--no-oauth'),
  };
}
