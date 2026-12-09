import {
  parseJsonWithPrecision,
  parseNumberWithPrecision,
  UnsupportedNumericPrecisionError,
} from '../json-precision.js';

export type CoercionMode = 'default' | 'raw-strings' | 'none';

export class DeferredNumericLiteral {
  constructor(
    readonly raw: string,
    readonly wasLiteralString = false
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
    if (nextToken !== undefined) {
      return { key, rawValue: nextToken, consumed: 2 };
    }
    warnMissingNamedArgumentValue(key);
    return { key, rawValue: '', consumed: 1 };
  }

  return undefined;
}

export function coerceValue(value: string, coercionMode: CoercionMode = 'default'): unknown {
  // Detect literals on the trimmed text, but return strings with their original whitespace.
  const trimmed = value.trim();
  if (trimmed === '') {
    return value;
  }
  if (coercionMode === 'none') {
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
      return new DeferredNumericLiteral(value);
    }
  }
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return parseJsonWithPrecision(trimmed);
    } catch (error) {
      if (error instanceof UnsupportedNumericPrecisionError) return new DeferredNumericLiteral(value);
      return value;
    }
  }
  if (coercionMode === 'default' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    try {
      parseNumberWithPrecision(trimmed);
    } catch (error) {
      if (error instanceof UnsupportedNumericPrecisionError) return new DeferredNumericLiteral(value, true);
      throw error;
    }
  }
  return value;
}

export function shouldPromoteSelectorToCommand(selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) {
    return false;
  }
  if (/\s/.test(trimmed)) {
    return true;
  }
  if (/^(?:\.{1,2}\/|~\/|\/)/.test(trimmed)) {
    return true;
  }
  if (/^[A-Za-z]:\\/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return true;
  }
  return false;
}

function warnMissingNamedArgumentValue(key: string): void {
  const hint =
    key === 'command' ? `Example: mcporter call iterm-mcp.write_to_terminal --args '{"command":"echo hi"}'` : undefined;
  const lines = [
    `[mcporter] Argument '${key}' was provided without a value.`,
    `Wrap the entire key/value pair in quotes (e.g., 'command: "echo hi"') or use --args with JSON.`,
  ];
  if (hint) {
    lines.push(hint);
  }
  console.warn(lines.join(' '));
}
