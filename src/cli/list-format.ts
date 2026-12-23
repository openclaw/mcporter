import type { ServerDefinition, ServerSource } from '../config.js';
import type { ConnectionIssue } from '../error-classifier.js';
import { analyzeConnectionError } from '../error-classifier.js';
import type { ConnectionInfo, ServerToolInfo } from '../runtime.js';
import { plainTerminalText } from '../terminal-text.js';
import { formatPathForDisplay } from './path-utils.js';
import { dimText, extraDimText, redText, yellowText } from './terminal.js';

export type StatusCategory = 'ok' | 'auth' | 'offline' | 'http' | 'error';

export type ListSummaryResult =
  | {
      status: 'ok';
      server: ServerDefinition;
      tools: ServerToolInfo[];
      connectionInfo?: ConnectionInfo;
      durationMs: number;
    }
  | {
      status: 'error';
      server: ServerDefinition;
      error: unknown;
      durationMs: number;
    };

export function renderServerListRow(result: ListSummaryResult, verbose: boolean): string {
  const description = result.server.description ? dimText(` — ${plainTerminalText(result.server.description)}`) : '';
  const durationLabel = dimText(`${(result.durationMs / 1000).toFixed(1)}s`);
  const sourceSuffix = formatSourceSuffix(result.server.sources ?? result.server.source, false, { verbose });
  const prefix = `- ${plainTerminalText(result.server.name)}${description}`;

  if (result.status === 'ok') {
    const count = result.tools.length;
    const tools = count === 0 ? 'no tools reported' : count === 1 ? '1 tool' : `${count} tools`;
    return `${prefix} (${tools}, ${durationLabel}${formatProtocolSuffix(result.connectionInfo, verbose)})${sourceSuffix}`;
  }
  const advice = classifyListError(result.error, result.server.name);
  return `${prefix} (${advice.colored}, ${durationLabel})${sourceSuffix}`;
}

function formatProtocolSuffix(info: ConnectionInfo | undefined, verbose: boolean | undefined): string {
  if (!verbose || !info?.protocolVersion) return '';
  return plainTerminalText(`, ${info.protocolVersion}${info.era ? ` ${info.era}` : ''}`);
}

export function formatSourceSuffix(
  sourceOrSources: ServerSource | readonly ServerSource[] | undefined,
  inline = false,
  options: { verbose?: boolean } = {}
): string {
  const sources = Array.isArray(sourceOrSources) ? [...sourceOrSources] : sourceOrSources ? [sourceOrSources] : [];
  if (sources.length === 0) {
    return '';
  }
  const verbose = options.verbose ?? false;
  if (!verbose) {
    const primary = sources[0];
    if (primary.kind !== 'import') {
      return '';
    }
    const formatted = plainTerminalText(formatPathForDisplay(primary.path));
    const tinted = extraDimText(inline ? formatted : `[source: ${formatted}]`);
    return inline ? tinted : ` ${tinted}`;
  }
  // When verbose, show every contributing source (primary first) so duplicates are discoverable.
  const [primary, ...alternates] = sources;
  const primaryLabel = buildSourceLabel(primary, 'primary');
  const altLabels = alternates.map((entry) => {
    const shadowedByLocal = primary.kind === 'local' && entry.kind !== 'local';
    return buildSourceLabel(entry, shadowedByLocal ? 'shadowed by local' : 'shadowed');
  });
  const label =
    altLabels.length === 0 ? `source: ${primaryLabel}` : `sources: ${[primaryLabel, ...altLabels].join(' · ')}`;
  const tinted = extraDimText(inline ? label : `[${label}]`);
  return inline ? tinted : ` ${tinted}`;
}

function buildSourceLabel(source: ServerSource, role: string): string {
  const label = source.importKind ? `${role}, ${source.importKind}` : role;
  return plainTerminalText(`${formatPathForDisplay(source.path)} (${label})`);
}

export function classifyListError(
  error: unknown,
  serverName: string,
  authCommand = `mcporter auth ${serverName}`
): {
  colored: string;
  summary: string;
  category: StatusCategory;
  authCommand?: string;
  issue: ConnectionIssue;
} {
  const issue = analyzeConnectionError(error);
  if (issue.kind === 'auth') {
    const hint = plainTerminalText(authCommand) === authCommand ? ` — run '${authCommand}'` : '';
    const note = yellowText(`auth required${hint}`);
    return { colored: note, summary: 'auth required', category: 'auth', authCommand, issue };
  }
  if (issue.kind === 'offline') {
    const note = redText('offline — unable to reach server');
    return { colored: note, summary: 'offline', category: 'offline', issue };
  }
  if (issue.kind === 'http') {
    const statusText = issue.statusCode ? `HTTP ${issue.statusCode}` : 'HTTP error';
    const detail = issue.rawMessage && issue.rawMessage !== String(issue.statusCode) ? ` — ${issue.rawMessage}` : '';
    const note = redText(plainTerminalText(`${statusText}${detail}`));
    return { colored: note, summary: statusText.toLowerCase(), category: 'http', issue };
  }
  const rawMessage = issue.rawMessage || 'unknown error';
  const note = redText(plainTerminalText(rawMessage));
  return { colored: note, summary: rawMessage, category: 'error', issue };
}
