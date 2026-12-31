import type { ServerDefinition } from '../config.js';
import { plainTerminalText, terminalJson } from '../terminal-text.js';
import type { ToolMetadata } from './generate/tools.js';
import type { SerializedConnectionIssue } from './json-output.js';
import { formatErrorMessage, serializeConnectionIssue } from './json-output.js';
import { buildTerminalToolDoc, buildTerminalToolSignature } from './list-detail-helpers.js';
import type { ListSummaryResult, StatusCategory } from './list-format.js';
import { classifyListError } from './list-format.js';
import { boldText, extraDimText } from './terminal.js';
import { formatTransportSummary } from './transport-utils.js';

export interface ListJsonServerEntry {
  name: string;
  status: StatusCategory;
  durationMs: number;
  description?: string;
  instructions?: string;
  protocolVersion?: string;
  era?: 'legacy' | 'modern';
  transport?: string;
  source?: ServerDefinition['source'];
  sources?: ServerDefinition['sources'];
  tools?: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
    outputSchema?: unknown;
  }>;
  issue?: SerializedConnectionIssue;
  authCommand?: string;
  error?: string;
}

export function printSingleServerHeader(
  definition: ServerDefinition,
  toolCount: number | undefined,
  durationMs: number | undefined,
  transportSummary: string,
  sourcePath: string | undefined,
  options?: { printSummaryNow?: boolean; instructions?: string }
): string {
  const prefix = boldText(plainTerminalText(definition.name));
  if (definition.description) {
    console.log(`${prefix} - ${extraDimText(plainTerminalText(definition.description))}`);
  } else {
    console.log(prefix);
  }
  const instructions = plainTerminalText(options?.instructions ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (instructions) {
    const clipped = instructions.length > 500 ? `${instructions.slice(0, 499)}…` : instructions;
    console.log(`  ${extraDimText(`Instructions: ${clipped}`)}`);
  }
  const summaryParts: string[] = [];
  summaryParts.push(
    extraDimText(typeof toolCount === 'number' ? `${toolCount} tool${toolCount === 1 ? '' : 's'}` : 'tools unavailable')
  );
  if (typeof durationMs === 'number') {
    summaryParts.push(extraDimText(`${durationMs}ms`));
  }
  if (transportSummary) {
    summaryParts.push(extraDimText(plainTerminalText(transportSummary)));
  }
  if (sourcePath) {
    summaryParts.push(sourcePath);
  }
  const summaryLine = `  ${summaryParts.join(extraDimText(' · '))}`;
  if (options?.printSummaryNow !== false) console.log(summaryLine);
  console.log('');
  return summaryLine;
}

export function printToolDetail(
  definition: ServerDefinition,
  metadata: ToolMetadata,
  { brief, schema, requiredOnly }: { brief: boolean; schema: boolean; requiredOnly: boolean }
) {
  if (brief) {
    const { signature, optionalSummary } = buildTerminalToolSignature({
      toolName: metadata.tool.name,
      outputSchema: metadata.tool.outputSchema,
      options: metadata.options,
      requiredOnly,
    });
    console.log(`  ${signature}`);
    if (optionalSummary) console.log(`  ${optionalSummary}`);
    console.log('');
    return { examples: [], optionalOmitted: Boolean(optionalSummary) };
  }
  const doc = buildTerminalToolDoc({
    serverName: definition.name,
    toolName: metadata.tool.name,
    description: metadata.tool.description,
    outputSchema: metadata.tool.outputSchema,
    options: metadata.options,
    requiredOnly,
    colorize: true,
    callSelector: exampleSelector(definition),
  });
  if (doc.docLines) {
    for (const line of doc.docLines) {
      console.log(`  ${line}`);
    }
  }
  console.log(`  ${doc.signature}`);
  if (doc.optionalSummary && requiredOnly) {
    console.log(`  ${doc.optionalSummary}`);
  }
  if (schema && metadata.tool.inputSchema) {
    console.log(indent(terminalJson(metadata.tool.inputSchema), '      '));
  }
  console.log('');
  return {
    examples: doc.examples,
    optionalOmitted: doc.hiddenOptions.length > 0,
  };
}

function exampleSelector(definition: ServerDefinition): string | undefined {
  if (definition.source?.kind !== 'local' || definition.source.path !== '<adhoc>') {
    return undefined;
  }
  if (definition.command.kind === 'http') {
    return String(definition.command.url);
  }
  return undefined;
}

export function createEmptyStatusCounts(): Record<StatusCategory, number> {
  return {
    ok: 0,
    auth: 0,
    offline: 0,
    http: 0,
    error: 0,
  };
}

export function summarizeStatusCounts(entries: ListJsonServerEntry[]): Record<StatusCategory, number> {
  const counts = createEmptyStatusCounts();
  entries.forEach((entry) => {
    counts[entry.status]++;
  });
  return counts;
}

export function buildJsonListEntry(
  result: ListSummaryResult,
  options: { includeSchemas: boolean; includeSources?: boolean; includeConnectionInfo?: boolean }
): ListJsonServerEntry {
  const { server, durationMs } = result;
  const advice =
    result.status === 'error' ? classifyListError(result.error, server.name, buildAuthCommandHint(server)) : undefined;
  const common: ListJsonServerEntry = {
    name: server.name,
    status: advice?.category ?? 'ok',
    durationMs,
    description: server.description,
    transport: formatTransportSummary(server),
    source: server.source,
    sources: options.includeSources ? server.sources : undefined,
  };
  if (result.status === 'error') {
    return {
      ...common,
      issue: serializeConnectionIssue(advice?.issue),
      authCommand: advice?.authCommand,
      error: formatErrorMessage(result.error),
    };
  }
  return {
    ...common,
    protocolVersion: options.includeConnectionInfo ? result.connectionInfo?.protocolVersion : undefined,
    era: options.includeConnectionInfo ? result.connectionInfo?.era : undefined,
    tools: result.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: options.includeSchemas ? tool.inputSchema : undefined,
      outputSchema: options.includeSchemas ? tool.outputSchema : undefined,
    })),
  };
}

export function buildAuthCommandHint(definition: ServerDefinition): string {
  if (definition.source?.kind === 'local' && definition.source.path === '<adhoc>') {
    if (definition.command.kind === 'http') {
      const url = definition.command.url instanceof URL ? definition.command.url.href : String(definition.command.url);
      return `mcporter auth ${url}`;
    }
    if (definition.command.kind === 'stdio') {
      const parts = [definition.command.command, ...(definition.command.args ?? [])];
      const rendered = parts.map(quoteCommandSegment).join(' ').trim();
      return rendered.length > 0 ? `mcporter auth --stdio ${rendered}` : 'mcporter auth --stdio';
    }
  }
  return `mcporter auth ${definition.name}`;
}

function indent(text: string, pad: string): string {
  return text
    .split('\n')
    .map((line) => pad + line)
    .join('\n');
}

function quoteCommandSegment(segment: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(segment)) {
    return segment;
  }
  return `'${segment.replace(/'/g, `'\\''`)}'`;
}
