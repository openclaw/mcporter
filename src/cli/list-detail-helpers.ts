import { plainTerminalText, terminalChoice } from '../terminal-text.js';
import { buildPlaceholder, type GeneratedOption } from './generate/tools.js';
import { buildDocComment } from './list-doc-comments.js';
import type { FlagUsageExtra } from './list-signature.js';
import {
  formatCallExpressionExample,
  formatFlagLabel,
  formatFlagUsage,
  formatFunctionSignature,
  formatOptionalSummary,
} from './list-signature.js';
import { extraDimText } from './terminal.js';

interface SelectDisplayOptionsResult {
  displayOptions: GeneratedOption[];
  hiddenOptions: GeneratedOption[];
}

export interface ToolDocInput {
  serverName: string;
  toolName: string;
  description?: string;
  outputSchema?: unknown;
  options: GeneratedOption[];
  requiredOnly: boolean;
  colorize?: boolean;
  exampleMaxLength?: number;
  flagExtras?: FlagUsageExtra[];
  defaultReturnType?: string;
  callSelector?: string;
}

export interface ToolDocModel {
  docLines?: string[];
  signature: string;
  tsSignature: string;
  flagUsage: string;
  optionalSummary?: string;
  examples: string[];
  displayOptions: GeneratedOption[];
  hiddenOptions: GeneratedOption[];
  optionDocs: ToolOptionDoc[];
}

export interface ToolOptionDoc {
  option: GeneratedOption;
  flagLabel: string;
  description: string;
}

const DEFAULT_MIN_VISIBLE_PARAMS = 5;
export function selectDisplayOptions(options: GeneratedOption[], requiredOnly: boolean): SelectDisplayOptionsResult {
  if (!requiredOnly || options.length <= DEFAULT_MIN_VISIBLE_PARAMS) {
    return { displayOptions: options, hiddenOptions: [] };
  }
  let extraSlots = DEFAULT_MIN_VISIBLE_PARAMS - options.filter((option) => option.required).length;
  const displayOptions: GeneratedOption[] = [];
  const hiddenOptions: GeneratedOption[] = [];
  for (const option of options) {
    if (option.required || extraSlots > 0) {
      displayOptions.push(option);
      if (!option.required) extraSlots--;
    } else {
      hiddenOptions.push(option);
    }
  }
  return { displayOptions, hiddenOptions };
}

function plainDescription(value?: string): string | undefined {
  return value?.split(/\r?\n/).map(plainTerminalText).join('\n');
}

function plainSignatureOption(option: GeneratedOption): GeneratedOption {
  return {
    ...option,
    property: plainTerminalText(option.property),
    description: plainDescription(option.description),
    formatHint: option.formatHint && plainTerminalText(option.formatHint),
  };
}

export function buildTerminalToolSignature({
  toolName,
  options,
  outputSchema,
  requiredOnly,
}: Pick<ToolDocInput, 'toolName' | 'options' | 'outputSchema' | 'requiredOnly'>) {
  const { displayOptions, hiddenOptions } = selectDisplayOptions(options, requiredOnly);
  return {
    signature: formatFunctionSignature(
      plainTerminalText(toolName),
      displayOptions.map(plainSignatureOption),
      outputSchema
    ),
    optionalSummary: formatOptionalSummary(
      hiddenOptions.map(({ property }) => ({ property: plainTerminalText(property) }))
    ),
  };
}

export function buildTerminalToolDoc(input: ToolDocInput): ToolDocModel {
  const display = {
    ...input,
    serverName: plainTerminalText(input.serverName),
    toolName: plainTerminalText(input.toolName),
    description: plainDescription(input.description),
    options: input.options.map((option) => ({
      ...plainSignatureOption(option),
      placeholder: option.enumValues?.length
        ? buildPlaceholder(option.cliName, option.type, option.enumValues.map(terminalChoice))
        : plainTerminalText(option.placeholder),
    })),
  };
  const doc = buildToolDoc(display);
  const exactNames =
    input.toolName === display.toolName &&
    input.serverName === display.serverName &&
    input.options.every(({ property }, i) => property === display.options[i]?.property);
  return exactNames ? doc : { ...doc, examples: [] };
}

export function buildToolDoc(input: ToolDocInput): ToolDocModel {
  const {
    serverName,
    toolName,
    description,
    outputSchema,
    options,
    requiredOnly,
    colorize = true,
    exampleMaxLength,
    flagExtras,
    defaultReturnType,
  } = input;
  const { displayOptions, hiddenOptions } = selectDisplayOptions(options, requiredOnly);
  const docLines = buildDocComment(description, options, { colorize });
  const signature = formatFunctionSignature(toolName, displayOptions, outputSchema, {
    colorize,
    defaultReturnType,
  });
  const tsSignature = colorize
    ? formatFunctionSignature(toolName, displayOptions, outputSchema, {
        colorize: false,
        defaultReturnType,
      })
    : signature;
  const flagUsage = formatFlagUsage(displayOptions, flagExtras, { colorize });
  const optionalSummary = hiddenOptions.length > 0 ? formatOptionalSummary(hiddenOptions, { colorize }) : undefined;
  const optionDocs = options.map((option) => ({
    option,
    flagLabel: formatFlagLabel(option),
    description: formatOptionDescription(option, colorize),
  }));
  const callExample = formatCallExpressionExample(serverName, toolName, displayOptions, {
    callSelector: input.callSelector,
    maxLength: exampleMaxLength ?? 80,
  });
  return {
    docLines,
    signature,
    tsSignature,
    flagUsage,
    optionalSummary,
    examples: [callExample],
    displayOptions,
    hiddenOptions,
    optionDocs,
  };
}

function formatOptionDescription(option: GeneratedOption, colorize: boolean): string {
  const tint = colorize ? extraDimText : (value: string): string => value;
  let description = option.description ? option.description : `Set ${option.property}.`;
  const detailParts: string[] = [];
  if (option.enumValues && option.enumValues.length > 0) {
    detailParts.push(`choices: ${option.enumValues.map(terminalChoice).join(', ')}`);
  }
  if (option.defaultValue !== undefined) {
    detailParts.push(`default: ${formatHelpValue(option.defaultValue)}`);
  }
  if (option.exampleValue) {
    detailParts.push(`example: ${terminalChoice(option.exampleValue)}`);
  }
  if (detailParts.length > 0) {
    description += ` (${detailParts.join('; ')})`;
  }
  return tint(plainTerminalText(description));
}

function formatHelpValue(value: unknown): string {
  if (typeof value === 'string') return terminalChoice(value);
  if (Array.isArray(value)) {
    return value.map((entry) => terminalChoice(String(entry))).join(', ');
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}
