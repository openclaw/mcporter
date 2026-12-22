import { expectValue, isOptionToken, readOption, takeTarget } from '../flag-utils.js';
import { looksLikeHttpUrl, splitHttpToolSelector } from '../http-utils.js';
import { extractGeneratorFlags } from './flag-parser.js';
import { looksLikeInlineCommand, normalizeCommandInput as normalizeGeneratedCommandInput } from './name-utils.js';
import type { CommandInput } from './types.js';
import { CliUsageError } from '../errors.js';

export interface GenerateFlags {
  server?: string;
  name?: string;
  command?: CommandInput;
  description?: string;
  output?: string;
  bundler?: 'rolldown' | 'bun';
  bundle?: boolean | string;
  compile?: boolean | string;
  runtime?: 'node' | 'bun';
  timeout?: number;
  minify?: boolean;
  from?: string;
  dryRun: boolean;
  includeTools?: string[];
  excludeTools?: string[];
}

export function parseGenerateFlags(args: string[]): GenerateFlags {
  const flags: GenerateFlags = { ...extractGeneratorFlags(args), dryRun: false };
  for (let index = 0; index < args.length;) {
    const { flag: token, value: next, width: size } = readOption(args, index);
    if (token === '--') break;
    let width = size;
    switch (token) {
      case '--dry-run':
        flags.dryRun = true;
        width = 1;
        break;
      case '--minify':
      case '--no-minify':
        flags.minify = token === '--minify';
        width = 1;
        break;
      case '--bundle':
      case '--compile': {
        const target =
          width === 2 && (next === undefined || isOptionToken(next)) ? true : expectValue(token, next, width);
        flags[token === '--bundle' ? 'bundle' : 'compile'] = target;
        if (target === true) width = 1;
        break;
      }
      case '--bundler': {
        const bundler = expectValue(token, next, width);
        if (bundler !== 'rolldown' && bundler !== 'bun') {
          throw new CliUsageError("--bundler must be 'rolldown' or 'bun'.");
        }
        flags.bundler = bundler;
        break;
      }
      case '--include-tools':
      case '--exclude-tools': {
        const key = token === '--include-tools' ? 'includeTools' : 'excludeTools';
        const names = expectValue(token, next, width)
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean);
        flags[key] = [...new Set([...(flags[key] ?? []), ...names])];
        break;
      }
      case '--command':
        flags.command = normalizeCommandInput(expectValue(token, next, width));
        break;
      case '--from':
        flags.from = expectValue(token, next, width);
        break;
      case '--server':
        flags.server = expectValue(token, next, width);
        break;
      case '--name':
        flags.name = expectValue(token, next, width);
        break;
      case '--description':
        flags.description = expectValue(token, next, width);
        break;
      case '--output':
        flags.output = expectValue(token, next, width);
        break;
      default:
        if (token?.startsWith('--')) throw new CliUsageError(`Unknown flag '${token}' for generate-cli.`);
        index++;
        continue;
    }
    args.splice(index, width);
  }
  if (!flags.server && !flags.command && !flags.from) {
    const positional = takeTarget(args);
    if (positional) {
      if (looksLikeInlineCommand(positional)) flags.command = normalizeCommandInput(positional);
      else if (looksLikeHttpUrl(positional) || positional.includes('://')) flags.command = positional;
      else flags.server = positional;
    }
  }
  return flags;
}

function normalizeCommandInput(value: string): CommandInput {
  const command = normalizeGeneratedCommandInput(value);
  return typeof command === 'string' ? (splitHttpToolSelector(command)?.baseUrl ?? command) : command;
}
