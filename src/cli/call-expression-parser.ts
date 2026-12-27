import {
  parseExpressionAt,
  type CallExpression,
  type Expression,
  type ObjectExpression,
  type Property,
  type SpreadElement,
  type UnaryExpression,
} from 'acorn';
import { parseNumberWithPrecision } from '../json-precision.js';

interface ParsedCallExpression {
  server?: string;
  tool: string;
  args: Record<string, unknown>;
  positionalArgs?: unknown[];
}

const ACORN_OPTIONS = {
  ecmaVersion: 'latest' as const,
  sourceType: 'module' as const,
};

export function parseCallExpressionFragment(raw: string): ParsedCallExpression | null {
  const trimmed = raw.trim();
  const openParen = trimmed.indexOf('(');
  if (openParen === -1 || !trimmed.endsWith(')')) {
    return null;
  }

  const prefix = trimmed.slice(0, openParen).trim();
  if (!prefix) {
    throw new Error('Expected a tool name before the argument list.');
  }

  const attempts = buildParseAttempts(trimmed.slice(openParen + 1, -1).trim());
  let callExpression: CallExpression | undefined;
  let parseError: Error | undefined;

  for (const candidate of attempts) {
    try {
      const source = `__call${candidate}`;
      const expression = parseExpressionAt(source, 0, ACORN_OPTIONS);
      if (expression.type === 'CallExpression') {
        if (expression.end !== source.length) {
          parseError = new Error('Unexpected tokens after call expression.');
          continue;
        }
        callExpression = expression;
        break;
      }
    } catch (error) {
      parseError = error instanceof Error ? error : new Error(String(error));
    }
  }

  if (!callExpression) {
    const message = parseError?.message ?? 'Unexpected token';
    throw new Error(`Unable to parse call expression: ${message}`);
  }

  const { arguments: args } = callExpression;
  if (args.length === 1 && args[0]?.type === 'ObjectExpression') {
    const named = extractObject(args[0]);
    return { ...splitPrefix(prefix), args: named };
  }
  const positionalArgs = args.map(extractValue);
  return { ...splitPrefix(prefix), args: {}, ...(positionalArgs.length ? { positionalArgs } : {}) };
}

function splitPrefix(prefix: string): { server?: string; tool: string } {
  const [first, ...rest] = prefix.split('.');
  if (!first) {
    throw new Error('Expected a tool name before the argument list.');
  }
  if (rest.length === 0) {
    return { tool: first };
  }
  return { server: first, tool: rest.join('.') };
}

function extractObject(expression: ObjectExpression): Record<string, unknown> {
  const entries: Array<[string, unknown]> = [];
  for (const property of expression.properties) {
    if (property.type !== 'Property') {
      throw new Error('Unsupported property type in call expression.');
    }
    if (property.kind !== 'init') {
      throw new Error('Only simple assignments are supported in call expressions.');
    }
    if (property.computed) {
      throw new Error('Computed property names are not supported in call expressions.');
    }
    entries.push([extractKey(property), extractValue(property.value)]);
  }
  return Object.fromEntries(entries);
}

function extractKey(property: Property): string {
  if (property.key.type === 'Identifier') {
    return property.key.name;
  }
  if (property.key.type === 'Literal' && typeof property.key.value === 'string') {
    return property.key.value;
  }
  throw new Error('Invalid argument name in call expression.');
}

function extractValue(value: Expression | SpreadElement): unknown {
  switch (value.type) {
    case 'Literal':
      return typeof value.value === 'number'
        ? parseNumberWithPrecision((value.raw ?? String(value.value)).replaceAll('_', ''))
        : (value.value ?? null);
    case 'ArrayExpression':
      return value.elements.map((element, index) => {
        if (!element) throw new Error(`Sparse array entries are not supported (index ${index}).`);
        return extractValue(element);
      });
    case 'ObjectExpression':
      return extractObject(value);
    case 'UnaryExpression':
      return extractUnary(value);
    case 'SpreadElement':
      throw new Error('Spread elements are not supported in call expressions.');
    default:
      throw new Error(`Unsupported argument expression: ${value.type}.`);
  }
}

function extractUnary(expression: UnaryExpression): unknown {
  const inner = expression.argument;
  if (expression.operator === '-' || expression.operator === '+') {
    if (inner.type !== 'Literal' || typeof inner.value !== 'number') {
      throw new Error('Unary operators are only supported for numeric literals.');
    }
    const numericValue = parseNumberWithPrecision((inner.raw ?? String(inner.value)).replaceAll('_', ''));
    return expression.operator === '-' ? -numericValue : numericValue;
  }
  if (expression.operator === '!') {
    if (inner.type !== 'Literal' || typeof inner.value !== 'boolean') {
      throw new Error('Logical negation is only supported for boolean literals.');
    }
    return !inner.value;
  }
  throw new Error(`Unsupported unary operator: ${expression.operator}`);
}

function buildParseAttempts(trimmedArgs: string): string[] {
  const attempts: string[] = [`(${trimmedArgs})`];
  const needsObjectWrap =
    !trimmedArgs.startsWith('{') &&
    !trimmedArgs.startsWith('({') &&
    !trimmedArgs.startsWith('[') &&
    /[A-Za-z0-9_]\s*:/.test(trimmedArgs);
  if (needsObjectWrap) {
    attempts.push(`({${trimmedArgs}})`);
  }
  return attempts;
}
