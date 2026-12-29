import { terminalJson, terminalLiteral } from '../terminal-text.js';
import { shellQuote } from './generate/template-data.js';
import type { GeneratedOption } from './generate/tools.js';
import { buildFallbackLiteral, inferType, pickExampleLiteral } from './generate/tools.js';
import { cyanText, dimText, extraDimText } from './terminal.js';

export interface SignatureFormatOptions {
  colorize?: boolean;
  defaultReturnType?: string;
}

export interface FlagUsageExtra {
  text: string;
  required?: boolean;
}

export function formatFunctionSignature(
  name: string,
  options: GeneratedOption[],
  outputSchema: unknown,
  formatOptions?: SignatureFormatOptions
): string {
  const colorize = formatOptions?.colorize !== false;
  const keyword = colorize ? extraDimText('function') : 'function';
  const formattedName = colorize ? cyanText(name) : name;
  const paramsText = options.map((option) => formatInlineParameter(option, colorize)).join(', ');
  const returnType = inferReturnTypeName(outputSchema) ?? formatOptions?.defaultReturnType;
  const signature = `${keyword} ${formattedName}(${paramsText})`;
  return returnType ? `${signature}: ${returnType};` : `${signature};`;
}

export function formatOptionalSummary(hiddenOptions: GeneratedOption[], options?: { colorize?: boolean }): string {
  const colorize = options?.colorize !== false;
  const maxNames = 5;
  const names = hiddenOptions.map((option) => option.property);
  if (names.length === 0) {
    return '';
  }
  const preview = names.slice(0, maxNames).join(', ');
  const suffix = names.length > maxNames ? ', ...' : '';
  const tint = colorize ? extraDimText : (value: string): string => value;
  return tint(`// optional (${names.length}): ${preview}${suffix}`);
}

export function formatFlagUsage(
  options: GeneratedOption[],
  extras?: FlagUsageExtra[],
  opts?: { colorize?: boolean }
): string {
  const colorize = opts?.colorize !== false;
  const entries: Array<{ text: string; required: boolean }> = options.map((option) => ({
    text: formatFlagLabel(option),
    required: option.required,
  }));
  if (extras) {
    entries.push(
      ...extras
        .map((extra) => ({
          text: extra.text.trim(),
          required: Boolean(extra.required),
        }))
        .filter((entry) => entry.text.length > 0)
    );
  }
  const parts = entries
    .filter((entry) => entry.text.length > 0)
    .map((entry) => (entry.required ? entry.text : `[${entry.text}]`));
  if (parts.length === 0) {
    return '';
  }
  const rendered = parts.join(' ');
  return colorize ? extraDimText(rendered) : rendered;
}

export function formatFlagLabel(option: GeneratedOption): string {
  return `--${option.cliName} ${option.placeholder}`.trim();
}

export function formatCallExpressionExample(
  serverName: string,
  toolName: string,
  options: GeneratedOption[],
  extra?: { callSelector?: string; maxLength?: number }
): string {
  const examples = options
    .map((option) => ({ option, literal: pickExampleLiteral(option) }))
    .filter(({ option, literal }) => option.required || literal !== undefined);
  const useObject = examples.some(
    ({ option }) => !IDENTIFIER_PATTERN.test(option.property) || option.property.endsWith('$')
  );
  const formatAssignments = (compact: boolean) =>
    examples.map(({ option, literal }) => {
      const quoteKey = useObject && (!compact || !IDENTIFIER_PATTERN.test(option.property));
      const key = quoteKey ? terminalJson(option.property) : option.property;
      const value = terminalLiteral(literal ?? buildFallbackLiteral(option));
      return compact ? `${key}:${value}` : `${key}: ${value}`;
    });

  const selector = extra?.callSelector ?? serverName;
  const render = (args: string[], separator = ', ') => {
    const body = args.join(separator);
    return `mcporter call ${shellQuote(`${selector}.${toolName}(${useObject ? `{${body}}` : body})`)}`;
  };
  const assignments = formatAssignments(false);
  const example = render(assignments);
  if (!assignments.length || extra?.maxLength === undefined || example.length <= extra.maxLength) return example;

  if (useObject) {
    const compact = render(formatAssignments(true), ',');
    if (compact.length <= extra.maxLength) return compact;
  }

  const visible: string[] = [];
  for (const assignment of assignments) {
    if (render([...visible, assignment, '...']).length > extra.maxLength) break;
    visible.push(assignment);
  }
  return render([...visible, '...']);
}

function formatInlineParameter(option: GeneratedOption, colorize: boolean): string {
  const typeAnnotation = formatTypeAnnotation(option, colorize);
  const optionalSuffix = option.required ? '' : '?';
  return `${option.property}${optionalSuffix}: ${typeAnnotation}`;
}

const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// Quote non-identifiers in object types and keep __proto__ as a data property.
export function formatParameterObjectType(options: GeneratedOption[]): string | undefined {
  if (options.length === 0) {
    return undefined;
  }
  const members = options.map((option) => {
    const optionalSuffix = option.required ? '' : '?';
    return `${formatPropertyKey(option.property)}${optionalSuffix}: ${formatTypeAnnotation(option, false)}`;
  });
  return `{ ${members.join('; ')} }`;
}

function formatPropertyKey(property: string): string {
  if (property === '__proto__') return '["__proto__"]';
  return IDENTIFIER_PATTERN.test(property) ? property : JSON.stringify(property);
}

export function inferReturnTypeName(schema: unknown): string | undefined {
  if (!schema || typeof schema !== 'object') {
    return undefined;
  }
  return inferSchemaDisplayType(schema as Record<string, unknown>);
}

// A schema title used in emitted TypeScript must not resolve to a language keyword.
const RESERVED_TYPE_NAMES = new Set([
  'any',
  'await',
  'bigint',
  'boolean',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'infer',
  'instanceof',
  'keyof',
  'never',
  'new',
  'null',
  'number',
  'object',
  'readonly',
  'return',
  'string',
  'super',
  'switch',
  'symbol',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'undefined',
  'unique',
  'unknown',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

const RESERVED_PARAMETERS = new Set([
  ...RESERVED_TYPE_NAMES,
  'arguments',
  'eval',
  'implements',
  'interface',
  'let',
  'package',
  'private',
  'protected',
  'public',
  'static',
]);

export function formatPositionalParameters(options: GeneratedOption[]): string {
  const names = new Set(options.map((option) => option.property));
  const lastRequired = options.findLastIndex((option) => option.required);
  return options
    .map((option, index) => {
      let name = option.property;
      if (!IDENTIFIER_PATTERN.test(name) || RESERVED_PARAMETERS.has(name)) {
        name = `arg${index + 1}`;
        while (names.has(name)) name += '_';
        names.add(name);
      }
      const type = formatTypeAnnotation(option, false);
      if (!option.required && index < lastRequired) return `${name}: ${type} | undefined`;
      return `${name}${option.required ? '' : '?'}: ${type}`;
    })
    .join(', ');
}

function toTypeName(title: string): string | undefined {
  if (IDENTIFIER_PATTERN.test(title) && !RESERVED_TYPE_NAMES.has(title)) {
    return title;
  }
  const joined = title
    .split(/[^A-Za-z0-9_$]+/)
    .filter(Boolean)
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join('');
  return IDENTIFIER_PATTERN.test(joined) ? joined : undefined;
}

function inferSchemaDisplayType(descriptor: Record<string, unknown>): string {
  const title = typeof descriptor.title === 'string' ? toTypeName(descriptor.title.trim()) : undefined;
  if (title) {
    return title;
  }
  const type = typeof descriptor.type === 'string' ? descriptor.type : undefined;
  if (!type && typeof descriptor.properties === 'object') {
    return 'object';
  }
  if ((!type || type === 'array') && descriptor.items && typeof descriptor.items === 'object') {
    return `${inferSchemaDisplayType(descriptor.items as Record<string, unknown>)}[]`;
  }
  if (!type && Array.isArray(descriptor.enum)) {
    const values = (descriptor.enum as unknown[]).filter((entry): entry is string => typeof entry === 'string');
    if (values.length > 0) {
      return values.map(terminalJson).join(' | ');
    }
  }
  if (type === 'array') return 'unknown[]';
  if (type === 'null') return 'null';
  return type ? inferType(descriptor) : 'unknown';
}

function formatTypeAnnotation(option: GeneratedOption, colorize: boolean): string {
  let baseType: string;
  if (option.enumValues && option.enumValues.length > 0) {
    const union = option.enumValues.map(terminalJson).join(' | ');
    baseType = option.type === 'array' ? `${option.enumValues.length > 1 ? `(${union})` : union}[]` : union;
  } else {
    baseType = option.type === 'array' ? `${scalarType(option.arrayItemType)}[]` : scalarType(option.type);
  }

  const tint = colorize ? dimText : (value: string): string => value;
  const base = tint(baseType);
  if (option.formatHint && option.type === 'string' && (!option.enumValues || option.enumValues.length === 0)) {
    const descriptionText = option.description?.toLowerCase() ?? '';
    const hintLower = option.formatHint.toLowerCase();
    const normalizedDescription = descriptionText.replace(/[\s_-]+/g, '');
    const normalizedHint = hintLower.replace(/[\s_-]+/g, '');
    const hasHintInDescription = descriptionText.includes(hintLower) || normalizedDescription.includes(normalizedHint);
    if (hasHintInDescription) {
      return base;
    }
    const hint = option.formatHint.replace(/[\r\n\u2028\u2029]/g, ' ').replaceAll('*/', '* /');
    return `${base} ${tint(`/* ${hint} */`)}`;
  }
  return base;
}

function scalarType(type: GeneratedOption['arrayItemType']): string {
  if (type === 'object') return 'Record<string, unknown>';
  return type ?? 'unknown';
}
