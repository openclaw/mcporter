import type { OutputFormat } from './output-utils.js';
import { CliUsageError } from './errors.js';

const OUTPUT_FORMATS: OutputFormat[] = ['auto', 'text', 'markdown', 'json', 'raw'];

interface ConsumeOutputOptions {
  defaultFormat?: OutputFormat;
  allowed?: OutputFormat[];
  enableRawShortcut?: boolean;
  jsonShortcutFlag?: string;
}

export function consumeOutputFormat(args: string[], options: ConsumeOutputOptions = {}): OutputFormat {
  const allowed = options.allowed ?? OUTPUT_FORMATS;
  let format = options.defaultFormat ?? 'auto';

  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === '--') {
      break;
    }
    if (token === '--output') {
      const value = args[index + 1];
      if (!value) {
        throw new CliUsageError("Flag '--output' requires a value.");
      }
      const selected = OUTPUT_FORMATS.find((candidate) => candidate === value);
      if (!selected) {
        throw new CliUsageError(`--output format must be one of: ${OUTPUT_FORMATS.join(', ')}.`);
      }
      if (!allowed.includes(selected)) {
        throw new CliUsageError(`--output format '${value}' is not supported for this command.`);
      }
      format = selected;
      args.splice(index, 2);
      continue;
    }
    const raw = options.enableRawShortcut !== false && token === '--raw';
    if (raw || (options.jsonShortcutFlag && token === options.jsonShortcutFlag)) {
      format = raw ? 'raw' : 'json';
      if (!allowed.includes(format)) {
        throw new CliUsageError(`${token} is not supported for this command.`);
      }
      args.splice(index, 1);
      continue;
    }
    index += 1;
  }

  if (!allowed.includes(format)) {
    throw new CliUsageError(`Format '${format}' is not supported for this command.`);
  }
  return format;
}

export function consumeTextOrJson(args: string[]): 'text' | 'json' {
  return consumeOutputFormat(args, {
    defaultFormat: 'text',
    allowed: ['text', 'json'],
    enableRawShortcut: false,
    jsonShortcutFlag: '--json',
  }) as 'text' | 'json';
}
