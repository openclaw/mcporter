import { registeredFlags } from './command-options.js';
import { expectValue } from './flag-utils.js';
import { looksLikeHttpUrl } from './http-utils.js';
import {
  parseJsonWithPrecision,
  parseNumberWithPrecision,
  UnsupportedNumericPrecisionError,
} from '../json-precision.js';

export type CoercionMode = 'default' | 'raw-strings' | 'none';

export class DeferredNumericLiteral {
  constructor(
    readonly raw: string,
    readonly source: 'number' | 'string' | 'json'
  ) {}
  toJSON(): never {
    throw new UnsupportedNumericPrecisionError();
  }
}

export interface ParsedKeyValueToken {
  key: string;
  rawValue: string;
  consumed: number;
}

export function parseKeyValueToken(token: string, nextToken: string | undefined): ParsedKeyValueToken | undefined {
  const eqIndex = token.indexOf('=');
  const colonIndex = token.indexOf(':');
  // The first separator owns the value; := is an alias for =.
  if (eqIndex !== -1 && (colonIndex === -1 || eqIndex <= colonIndex + 1)) {
    const keyEnd = eqIndex > 0 && token[eqIndex - 1] === ':' ? eqIndex - 1 : eqIndex;
    const key = token.slice(0, keyEnd);
    const rawValue = token.slice(eqIndex + 1);
    if (!key) {
      return undefined;
    }
    return { key, rawValue, consumed: 1 };
  }

  if (colonIndex !== -1) {
    const key = token.slice(0, colonIndex);
    const remainder = token.slice(colonIndex + 1);
    if (!key) {
      return undefined;
    }
    if (remainder.length > 0) {
      // In a single `key: value` token the whitespace after the colon separates; it is not part of the value.
      return { key, rawValue: remainder.replace(/^\s+(?=\S)/, ''), consumed: 1 };
    }
    return { key, rawValue: expectValue(key, nextToken, 2, registeredFlags('call')), consumed: 2 };
  }

  return undefined;
}

export function coerceValue(value: string, coercionMode: CoercionMode = 'default'): unknown {
  // Detect literals on the trimmed text, but return strings with their original whitespace.
  const trimmed = value.trim();
  if (trimmed === '' || coercionMode === 'none') {
    return value;
  }
  if (trimmed === 'true' || trimmed === 'false') {
    return trimmed === 'true';
  }
  if (trimmed === 'null' || trimmed === 'none') {
    return null;
  }
  if (coercionMode === 'default' && Number.isFinite(Number(trimmed)) && trimmed === `${Number(trimmed)}`) {
    try {
      return parseNumberWithPrecision(trimmed);
    } catch (error) {
      if (!(error instanceof UnsupportedNumericPrecisionError)) throw error;
      return new DeferredNumericLiteral(value, 'number');
    }
  }
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return parseJsonWithPrecision(trimmed);
    } catch (error) {
      if (error instanceof UnsupportedNumericPrecisionError) return new DeferredNumericLiteral(value, 'json');
      return value;
    }
  }
  if (coercionMode === 'default' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    try {
      parseNumberWithPrecision(trimmed);
    } catch (error) {
      if (error instanceof UnsupportedNumericPrecisionError) return new DeferredNumericLiteral(value, 'string');
      throw error;
    }
  }
  return value;
}

// Negative numbers and text with spaces are data when a tool name is supplied separately.
function isCallName(token: string | undefined): token is string {
  return !!token && !/[\s=:]/.test(token) && !(token.startsWith('-') && Number.isFinite(Number(token)));
}

export function shouldPromoteSelectorToCommand(selector: string): boolean {
  const trimmed = selector.trim();
  return /\s/.test(trimmed) || /^(?:\.{1,2}\/|~\/|\/|[A-Za-z]:\\|\\\\)/.test(trimmed);
}

export function takeCallTargets(
  positional: string[],
  flags: { server: boolean; tool: boolean; stdio: boolean; http: boolean },
  toolAlias = positional.some((arg) => /^tool[:=]/.test(arg))
) {
  const [first, second] = positional;
  // Ad-hoc calls accept a name hint before the tool. Retain data in that slot instead of discarding it.
  if ((flags.http || flags.stdio) && !flags.server && !flags.tool && isCallName(second)) {
    const [tool] = positional.splice(1, 1);
    const hint = isCallName(first) ? positional.shift() : undefined;
    return { tool, selector: flags.http ? hint : undefined };
  }
  const hint =
    isCallName(first) && (flags.tool || toolAlias || (flags.http && first.indexOf('.') > 0 && !first.endsWith('.')));
  const needsSelector = !flags.server && (hint || (!flags.stdio && !flags.http));
  const target = needsSelector ? positional.shift() : undefined;
  const stdioCommand =
    target && !flags.stdio && !flags.http && shouldPromoteSelectorToCommand(target) ? target : undefined;
  const selector = stdioCommand ? undefined : target;
  const next = positional[0];
  const dotted = selector?.includes('.') && !looksLikeHttpUrl(selector);
  const separateTool = (!dotted || (flags.http && isCallName(next))) && (!toolAlias || isCallName(next));
  const tool = !flags.tool && separateTool && next && !/[=:]/.test(next) ? positional.shift() : undefined;
  return { selector, stdioCommand, tool };
}
