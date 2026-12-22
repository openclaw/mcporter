import { expectValue, readOption } from './flag-utils.js';
import fs from 'node:fs';
import { parseJsonWithPrecision } from '../json-precision.js';
import type { EphemeralServerSpec } from './adhoc-server.js';
import { parseLeadingCallExpression } from './call-argument-expression.js';
import {
  type CoercionMode,
  coerceValue,
  DeferredNumericLiteral,
  isCallName,
  parseKeyValueToken,
  shouldPromoteSelectorToCommand,
} from './call-argument-values.js';
import { buildUnknownCallFlagMessage } from './call-help.js';
import { extractEphemeralServerFlags } from './ephemeral-flags.js';
import { CliUsageError } from './errors.js';
import { looksLikeHttpUrl } from './http-utils.js';
import { consumeOutputFormat } from './output-format.js';
import type { OutputFormat } from './output-utils.js';
import { consumeTimeoutFlag } from './timeouts.js';

export interface CallArgsParseResult {
  selector?: string;
  server?: string;
  tool?: string;
  // Set when `tool` is the bare positional after the selector, not --tool / tool=.
  toolFromPositional?: boolean;
  args: Record<string, unknown>;
  schemaStringCoercionCandidates?: Record<string, string>;
  schemaArrayCoercionCandidates?: Record<string, string>;
  genericLongFlagArguments?: Array<{ key: string; token: string }>;
  positionalArgs?: unknown[];
  tailLog: boolean;
  output: OutputFormat;
  timeoutMs?: number;
  disableOAuth?: boolean;
  ephemeral?: EphemeralServerSpec;
  rawStrings?: boolean;
  saveImagesDir?: string;
}

export function parseCallArguments(args: string[]): CallArgsParseResult {
  const ephemeral = extractEphemeralServerFlags(args);
  const result: CallArgsParseResult = {
    args: Object.create(null) as Record<string, unknown>,
    tailLog: false,
    output: consumeOutputFormat(args),
    ephemeral,
  };

  const { positional, literalPositional, coercionMode } = scanCallTokens(args, result);
  applyLeadingCallExpression(positional, result);
  resolveSelectorAndTool(positional, result);
  applyTrailingArguments(positional, result, coercionMode);
  if (result.server && result.selector?.includes('.') && !looksLikeHttpUrl(result.selector)) {
    result.tool ??= result.selector.slice(result.selector.indexOf('.') + 1);
    result.selector = undefined;
  }
  for (const token of literalPositional) {
    (result.positionalArgs ??= []).push(coerceValue(token, coercionMode));
  }

  // Replay compares against ordinary JSON records, including their prototypes.
  result.args = { ...result.args };
  return result;
}

function scanCallTokens(args: string[], result: CallArgsParseResult) {
  const positional: string[] = [];
  let coercionMode: CoercionMode = 'default';
  for (let index = 0; index < args.length; index++) {
    const { flag: token, value, width } = readOption(args, index);
    if (!token) continue;
    switch (token) {
      case '--':
        return { positional, literalPositional: args.slice(index + 1), coercionMode };
      case '--server':
      case '--mcp':
      case '--tool':
      case '--save-images': {
        const key = token === '--tool' ? 'tool' : token === '--save-images' ? 'saveImagesDir' : 'server';
        result[key] = expectValue(token, value, width);
        index += width - 1;
        break;
      }
      case '--timeout':
        result.timeoutMs = consumeTimeoutFlag(args, index);
        index--;
        break;
      case '--tail-log':
        result.tailLog = true;
        break;
      case '--no-oauth':
        result.disableOAuth = true;
        break;
      case '--yes':
        break;
      case '--raw-strings':
      case '--no-coerce':
        coercionMode = token === '--raw-strings' ? 'raw-strings' : 'none';
        result.rawStrings = true;
        break;
      case '--args':
      case '--params':
      case '--json': {
        applyJsonArgs(result, token, expectValue(token, value, width));
        index += width - 1;
        break;
      }
      default:
        if (token.startsWith('--')) {
          handleNamedArgumentFlag(result, args[index]!, token.slice(2), expectValue(token, value, width), coercionMode);
          index += width - 1;
        } else {
          positional.push(token);
        }
    }
  }
  return { positional, literalPositional: [], coercionMode };
}

function applyLeadingCallExpression(positional: string[], result: CallArgsParseResult): void {
  const callExpression = positional[0] && parseLeadingCallExpression(positional[0]);
  if (!callExpression) return;
  positional.shift();
  if (callExpression.server) {
    if (result.server && result.server !== callExpression.server) {
      throw new Error(
        `Conflicting server names: '${result.server}' from flags and '${callExpression.server}' from call expression.`
      );
    }
    result.server = result.server ?? callExpression.server;
  }
  if (result.tool && result.tool !== callExpression.tool) {
    throw new Error(
      `Conflicting tool names: '${result.tool}' from flags and '${callExpression.tool}' from call expression.`
    );
  }
  result.tool = callExpression.tool;
  clearCoercionCandidates(result, Object.keys(callExpression.args));
  Object.assign(result.args, callExpression.args);
  if (callExpression.positionalArgs && callExpression.positionalArgs.length > 0) {
    result.positionalArgs = [...(result.positionalArgs ?? []), ...callExpression.positionalArgs];
  }
}

function resolveSelectorAndTool(positional: string[], result: CallArgsParseResult): void {
  const [first, second] = positional;
  const toolAlias = positional.some((arg) => /^tool[:=]/.test(arg));
  const httpAlias = isCallName(first) && (first.includes('.') || result.tool || isCallName(second) || toolAlias);
  const needsSelector = !result.ephemeral?.stdioCommand && (!result.ephemeral?.httpUrl || httpAlias);
  if (positional.length && !result.server && needsSelector) {
    result.selector = positional.shift();
  }
  if (
    !result.server &&
    result.selector &&
    shouldPromoteSelectorToCommand(result.selector) &&
    !result.ephemeral?.stdioCommand
  ) {
    result.ephemeral = { ...result.ephemeral, stdioCommand: result.selector };
    result.selector = undefined;
  }
  const nextPositional = positional[0];
  if (
    result.selector?.includes('.') &&
    !looksLikeHttpUrl(result.selector) &&
    !(result.ephemeral?.httpUrl && isCallName(nextPositional))
  )
    return;
  if (toolAlias && !isCallName(nextPositional)) return;
  if (!result.tool && nextPositional !== undefined && !nextPositional.includes('=') && !nextPositional.includes(':')) {
    result.tool = positional.shift();
    result.toolFromPositional = true;
  }
}

function applyTrailingArguments(positional: string[], result: CallArgsParseResult, coercionMode: CoercionMode): void {
  const trailingPositional: unknown[] = [];
  for (let index = 0; index < positional.length;) {
    const token = positional[index];
    if (!token) {
      index += 1;
      continue;
    }
    const parsed = parseKeyValueToken(token, positional[index + 1]);
    if (!parsed) {
      trailingPositional.push(coerceValue(token, coercionMode));
      index += 1;
      continue;
    }
    index += parsed.consumed;
    const { value, schemaValue } = resolveNamedArgumentValue(parsed.rawValue, coercionMode);
    if ((parsed.key === 'server' || parsed.key === 'tool') && !result[parsed.key]) {
      if (typeof value !== 'string') {
        throw new Error(`Argument '${parsed.key}' must be a string value.`);
      }
      result[parsed.key] = expectValue(parsed.key, value, 1);
      continue;
    }
    setNamedArgument(result, parsed.key, value, schemaValue);
  }
  if (trailingPositional.length > 0) {
    result.positionalArgs = [...(result.positionalArgs ?? []), ...trailingPositional];
  }
}

function applyJsonArgs(result: CallArgsParseResult, flagName: string, rawFlagValue: string): void {
  const raw = rawFlagValue === '-' ? fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '') : rawFlagValue;
  let decoded: unknown;
  try {
    decoded = parseJsonWithPrecision(raw);
  } catch (error) {
    throw new CliUsageError(`Unable to parse ${flagName}: ${(error as Error).message}`, { cause: error });
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new CliUsageError(`Unable to parse ${flagName}: ${flagName} must be a JSON object.`);
  }
  clearCoercionCandidates(result, Object.keys(decoded));
  Object.assign(result.args, decoded);
}

function setNamedArgument(result: CallArgsParseResult, key: string, value: unknown, schemaValue: string): void {
  clearCoercionCandidates(result, [key]);
  if (typeof value !== 'string') {
    result.schemaStringCoercionCandidates ??= Object.create(null) as Record<string, string>;
    result.schemaStringCoercionCandidates[key] = schemaValue;
  }
  result.args[key] = value;
}

function clearCoercionCandidates(result: CallArgsParseResult, keys: string[]): void {
  for (const key of keys) {
    delete result.schemaStringCoercionCandidates?.[key];
    delete result.schemaArrayCoercionCandidates?.[key];
  }
}

function handleNamedArgumentFlag(
  result: CallArgsParseResult,
  token: string,
  rawKey: string,
  rawValue: string,
  coercionMode: CoercionMode
): void {
  const key = normalizeLongFlagArgumentKey(rawKey);
  if (!key) {
    throw new CliUsageError(buildUnknownCallFlagMessage(token));
  }

  const { value, schemaValue } = resolveNamedArgumentValue(rawValue, coercionMode);
  setNamedArgument(result, key, value, schemaValue);
  if (
    coercionMode === 'default' &&
    (typeof value === 'string' || (value instanceof DeferredNumericLiteral && value.wasLiteralString))
  ) {
    result.schemaArrayCoercionCandidates ??= Object.create(null) as Record<string, string>;
    result.schemaArrayCoercionCandidates[key] = schemaValue;
  }
  result.genericLongFlagArguments ??= [];
  result.genericLongFlagArguments.push({ key, token });
}

function resolveNamedArgumentValue(
  rawValue: string,
  coercionMode: CoercionMode
): { value: unknown; schemaValue: string } {
  if (rawValue.startsWith('@@')) {
    const literal = rawValue.slice(1);
    return { value: literal, schemaValue: literal };
  }
  if (!rawValue.startsWith('@')) {
    return { value: coerceValue(rawValue, coercionMode), schemaValue: rawValue };
  }

  const filePath = rawValue.slice(1);
  if (!filePath) {
    throw new CliUsageError("Argument file reference '@' requires a path. Use '@@' for a literal leading '@'.");
  }

  let contents: Buffer;
  try {
    contents = fs.readFileSync(filePath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliUsageError(`Unable to read argument file '${filePath}': ${detail}`);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(contents);
    return { value: text, schemaValue: text };
  } catch {
    throw new CliUsageError(`Argument file '${filePath}' is not valid UTF-8 text.`);
  }
}

function normalizeLongFlagArgumentKey(rawKey: string): string {
  if (!rawKey || rawKey.startsWith('-')) {
    return '';
  }
  return rawKey.replace(/-([a-zA-Z0-9])/g, (_match, char: string) => char.toUpperCase());
}
