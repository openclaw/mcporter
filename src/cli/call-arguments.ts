import fs from 'node:fs';
import { parseJsonWithPrecision } from '../json-precision.js';
import type { EphemeralServerSpec } from './adhoc-server.js';
import { parseLeadingCallExpression } from './call-argument-expression.js';
import {
  type CoercionMode,
  coerceValue,
  DeferredNumericLiteral,
  parseKeyValueToken,
  shouldPromoteSelectorToCommand,
} from './call-argument-values.js';
import { buildUnknownCallFlagMessage } from './call-help.js';
import { extractEphemeralServerFlags } from './ephemeral-flags.js';
import { CliUsageError } from './errors.js';
import { consumeOutputFormat } from './output-format.js';
import type { OutputFormat } from './output-utils.js';
import { consumeTimeoutFlag } from './timeouts.js';

export interface GenericLongFlagArgument {
  key: string;
  token: string;
}

export interface CallArgsParseResult {
  selector?: string;
  server?: string;
  tool?: string;
  // Set when `tool` is the bare positional after the selector, not --tool / tool=.
  toolFromPositional?: boolean;
  args: Record<string, unknown>;
  schemaStringCoercionCandidates?: Record<string, string>;
  schemaArrayCoercionCandidates?: Record<string, string>;
  genericLongFlagArguments?: GenericLongFlagArgument[];
  positionalArgs?: unknown[];
  tailLog: boolean;
  output: OutputFormat;
  timeoutMs?: number;
  disableOAuth?: boolean;
  ephemeral?: EphemeralServerSpec;
  rawStrings?: boolean;
  saveImagesDir?: string;
}

interface FlagParseState {
  coercionMode: CoercionMode;
}

interface FlagHandlerContext {
  args: string[];
  index: number;
  result: CallArgsParseResult;
  state: FlagParseState;
}

type FlagHandler = (context: FlagHandlerContext) => number;

interface ScannedCallTokens {
  positional: string[];
  literalPositional: string[];
}

interface CallExpressionResolution {
  callExpressionProvidedServer: boolean;
  callExpressionProvidedTool: boolean;
}

const FLAG_HANDLERS = new Map<string, FlagHandler>([
  ['--server', handleServerFlag],
  ['--mcp', handleServerFlag],
  ['--tool', handleToolFlag],
  ['--timeout', handleTimeoutFlag],
  ['--tail-log', handleTailLogFlag],
  ['--no-oauth', handleDisableOAuthFlag],
  ['--save-images', handleSaveImagesFlag],
  ['--yes', handleNoopFlag],
  ['--raw-strings', handleRawStringsFlag],
  ['--no-coerce', handleNoCoerceFlag],
  ['--args', handleArgsFlag],
  ['--params', handleParamsFlag],
  ['--json', handleJsonArgsFlag],
]);

export function parseCallArguments(args: string[]): CallArgsParseResult {
  const result: CallArgsParseResult = {
    args: Object.create(null) as Record<string, unknown>,
    tailLog: false,
    output: 'auto',
  };
  const flagState: FlagParseState = { coercionMode: 'default' };
  const ephemeral = extractEphemeralServerFlags(args);
  result.ephemeral = ephemeral;
  result.output = consumeOutputFormat(args, {
    defaultFormat: 'auto',
  });
  const { positional, literalPositional } = scanCallTokens(args, result, flagState);
  const { callExpressionProvidedServer, callExpressionProvidedTool } = applyLeadingCallExpression(positional, result);
  resolveSelectorAndTool(positional, result, callExpressionProvidedServer, callExpressionProvidedTool);
  applyTrailingArguments(positional, result, flagState);
  appendLiteralPositionalArguments(literalPositional, result, flagState);
  // Replay compares against ordinary JSON records, including their prototypes.
  result.args = { ...result.args };
  return result;
}

function scanCallTokens(args: string[], result: CallArgsParseResult, state: FlagParseState): ScannedCallTokens {
  const positional: string[] = [];
  const literalPositional: string[] = [];
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (!token) {
      index += 1;
      continue;
    }
    if (token === '--') {
      literalPositional.push(...args.slice(index + 1));
      break;
    }
    const flagHandler = FLAG_HANDLERS.get(token);
    if (flagHandler) {
      index = flagHandler({ args, index, result, state });
      continue;
    }
    if (token.startsWith('--')) {
      index = handleNamedArgumentFlag({ args, index, result, state });
      continue;
    }
    positional.push(token);
    index += 1;
  }
  return { positional, literalPositional };
}

function applyLeadingCallExpression(positional: string[], result: CallArgsParseResult): CallExpressionResolution {
  if (positional.length === 0) {
    return { callExpressionProvidedServer: false, callExpressionProvidedTool: false };
  }
  const rawToken = positional[0] ?? '';
  const callExpression = parseLeadingCallExpression(rawToken);
  if (!callExpression) {
    return { callExpressionProvidedServer: false, callExpressionProvidedTool: false };
  }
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
  return {
    callExpressionProvidedServer: Boolean(callExpression.server),
    callExpressionProvidedTool: Boolean(callExpression.tool),
  };
}

function resolveSelectorAndTool(
  positional: string[],
  result: CallArgsParseResult,
  callExpressionProvidedServer: boolean,
  callExpressionProvidedTool: boolean
): void {
  if (!result.selector && positional.length > 0 && !callExpressionProvidedServer && !result.server) {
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
    !result.tool &&
    nextPositional !== undefined &&
    !nextPositional.includes('=') &&
    !nextPositional.includes(':') &&
    !callExpressionProvidedTool
  ) {
    result.tool = positional.shift();
    result.toolFromPositional = true;
  }
}

function applyTrailingArguments(positional: string[], result: CallArgsParseResult, state: FlagParseState): void {
  const trailingPositional: unknown[] = [];
  for (let index = 0; index < positional.length;) {
    const token = positional[index];
    if (!token) {
      index += 1;
      continue;
    }
    const parsed = parseKeyValueToken(token, positional[index + 1]);
    if (!parsed) {
      trailingPositional.push(coerceValue(token, state.coercionMode));
      index += 1;
      continue;
    }
    index += parsed.consumed;
    const { value, schemaValue } = resolveNamedArgumentValue(parsed.rawValue, state.coercionMode);
    if (parsed.key === 'tool' && !result.tool) {
      if (typeof value !== 'string') {
        throw new Error("Argument 'tool' must be a string value.");
      }
      result.tool = value as string;
      continue;
    }
    if (parsed.key === 'server' && !result.server) {
      if (typeof value !== 'string') {
        throw new Error("Argument 'server' must be a string value.");
      }
      result.server = value as string;
      continue;
    }
    if (typeof value !== 'string') {
      result.schemaStringCoercionCandidates ??= Object.create(null) as Record<string, string>;
      result.schemaStringCoercionCandidates[parsed.key] = schemaValue;
    }
    result.args[parsed.key] = value;
  }
  if (trailingPositional.length > 0) {
    result.positionalArgs = [...(result.positionalArgs ?? []), ...trailingPositional];
  }
}

function appendLiteralPositionalArguments(
  literalPositional: string[],
  result: CallArgsParseResult,
  state: FlagParseState
): void {
  if (literalPositional.length === 0) {
    return;
  }
  result.positionalArgs = [
    ...(result.positionalArgs ?? []),
    ...literalPositional.map((token) => coerceValue(token, state.coercionMode)),
  ];
}

function handleServerFlag(context: FlagHandlerContext): number {
  const token = context.args[context.index] ?? '--server';
  context.result.server = consumeFlagValue(context.args, context.index, token);
  return context.index + 2;
}

function handleToolFlag(context: FlagHandlerContext): number {
  context.result.tool = consumeFlagValue(context.args, context.index, '--tool');
  return context.index + 2;
}

function handleTimeoutFlag(context: FlagHandlerContext): number {
  context.result.timeoutMs = consumeTimeoutFlag(context.args, context.index, {
    flagName: '--timeout',
    missingValueMessage: '--timeout requires a value (milliseconds).',
  });
  // consumeTimeoutFlag removes the flag/value pair in-place; stay on the same index.
  return context.index;
}

function handleTailLogFlag(context: FlagHandlerContext): number {
  context.result.tailLog = true;
  return context.index + 1;
}

function handleDisableOAuthFlag(context: FlagHandlerContext): number {
  context.result.disableOAuth = true;
  return context.index + 1;
}

function handleSaveImagesFlag(context: FlagHandlerContext): number {
  context.result.saveImagesDir = consumeFlagValue(
    context.args,
    context.index,
    '--save-images',
    '--save-images requires a directory path.'
  );
  return context.index + 2;
}

function handleNoopFlag(context: FlagHandlerContext): number {
  return context.index + 1;
}

function handleRawStringsFlag(context: FlagHandlerContext): number {
  context.state.coercionMode = 'raw-strings';
  context.result.rawStrings = true;
  return context.index + 1;
}

function handleNoCoerceFlag(context: FlagHandlerContext): number {
  context.state.coercionMode = 'none';
  context.result.rawStrings = true;
  return context.index + 1;
}

function handleArgsFlag(context: FlagHandlerContext): number {
  return consumeJsonArgsFlag(context, '--args', '--args requires a JSON value.');
}

function handleParamsFlag(context: FlagHandlerContext): number {
  return consumeJsonArgsFlag(context, '--params', '--params requires a JSON value.');
}

function handleJsonArgsFlag(context: FlagHandlerContext): number {
  return consumeJsonArgsFlag(context, '--json', '--json requires a JSON object value.');
}

function consumeJsonArgsFlag(context: FlagHandlerContext, flagName: string, missingValueMessage: string): number {
  const rawFlagValue = consumeFlagValue(context.args, context.index, flagName, missingValueMessage);
  // A file piped in from Windows may start with a UTF-8 BOM, which JSON.parse rejects.
  const raw = rawFlagValue === '-' ? fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '') : rawFlagValue;
  let decoded: unknown;
  try {
    decoded = parseJsonWithPrecision(raw);
  } catch (error) {
    throw new Error(`Unable to parse ${flagName}: ${(error as Error).message}`, { cause: error });
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error(`Unable to parse ${flagName}: ${flagName} must be a JSON object.`);
  }
  clearCoercionCandidates(context.result, Object.keys(decoded));
  Object.assign(context.result.args, decoded);
  return context.index + 2;
}

// Explicitly typed values (JSON flags, call expressions) replace earlier raw text, so drop its schema-repair hints.
function clearCoercionCandidates(result: CallArgsParseResult, keys: string[]): void {
  for (const key of keys) {
    delete result.schemaStringCoercionCandidates?.[key];
    delete result.schemaArrayCoercionCandidates?.[key];
  }
}

function handleNamedArgumentFlag(context: FlagHandlerContext): number {
  const token = context.args[context.index] ?? '';
  const body = token.slice(2);
  const eqIndex = body.indexOf('=');
  const rawKey = eqIndex === -1 ? body : body.slice(0, eqIndex);
  const key = normalizeLongFlagArgumentKey(rawKey);
  if (!key) {
    throw new CliUsageError(buildUnknownCallFlagMessage(token));
  }

  const rawValue =
    eqIndex === -1
      ? consumeFlagValue(context.args, context.index, token, `Flag '${token}' requires a value.`)
      : body.slice(eqIndex + 1);
  const { value, schemaValue } = resolveNamedArgumentValue(rawValue, context.state.coercionMode);
  if (typeof value !== 'string') {
    context.result.schemaStringCoercionCandidates ??= Object.create(null) as Record<string, string>;
    context.result.schemaStringCoercionCandidates[key] = schemaValue;
  }
  if (
    context.state.coercionMode === 'default' &&
    (typeof value === 'string' || (value instanceof DeferredNumericLiteral && value.wasLiteralString))
  ) {
    context.result.schemaArrayCoercionCandidates ??= Object.create(null) as Record<string, string>;
    context.result.schemaArrayCoercionCandidates[key] = schemaValue;
  }
  context.result.genericLongFlagArguments ??= [];
  context.result.genericLongFlagArguments.push({ key, token });
  context.result.args[key] = value;
  return context.index + (eqIndex === -1 ? 2 : 1);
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

function consumeFlagValue(args: string[], index: number, token: string, missingValueMessage?: string): string {
  const value = args[index + 1];
  if (value) {
    return value;
  }
  throw new Error(missingValueMessage ?? `Flag '${token}' requires a value.`);
}
