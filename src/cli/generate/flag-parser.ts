import { expectValue, readOption } from '../flag-utils.js';
import { parsePositiveInteger } from '../timeouts.js';
import { CliUsageError } from '../errors.js';

export interface GeneratorCommonFlags {
  runtime?: 'node' | 'bun';
  timeout?: number;
  includeOptional?: boolean;
}

interface ExtractOptions {
  allowIncludeOptional?: boolean;
}

export function extractGeneratorFlags(args: string[], options: ExtractOptions = {}): GeneratorCommonFlags {
  const result: GeneratorCommonFlags = {};
  let index = 0;
  while (index < args.length) {
    const { flag: token, value, width } = readOption(args, index);
    if (token === '--') break;
    if (token === '--runtime') {
      if (value !== 'node' && value !== 'bun') {
        throw new CliUsageError("--runtime must be 'node' or 'bun'.");
      }
      result.runtime = value;
      args.splice(index, width);
      continue;
    }
    if (token === '--timeout') {
      const parsed = parsePositiveInteger(expectValue(token, value, width));
      if (parsed === undefined) {
        throw new CliUsageError('--timeout must be a positive integer.');
      }
      result.timeout = parsed;
      args.splice(index, width);
      continue;
    }
    if (options.allowIncludeOptional && (token === '--include-optional' || token === '--all-parameters')) {
      result.includeOptional = true;
      args.splice(index, 1);
      continue;
    }
    index += 1;
  }
  return result;
}
