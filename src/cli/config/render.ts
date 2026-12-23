import type { ServerDefinition } from '../../config-schema.js';
import { pickSharedDefinitionFields } from '../../definition-fields.js';
import { boldText, dimText } from '../terminal.js';
import { COLOR_ENABLED } from './shared.js';

export function serializeDefinition(definition: ServerDefinition) {
  const { name, description, source, env, command } = definition;
  const shared = {
    name,
    description,
    source: source ?? { kind: 'local', path: '' },
    ...pickSharedDefinitionFields(definition),
    env,
    transport: command.kind,
  };
  return command.kind === 'http'
    ? { ...shared, baseUrl: command.url.href, headers: command.headers }
    : { ...shared, command: command.command, args: command.args, cwd: command.cwd };
}

export function printServerSummary(definition: ServerDefinition): void {
  const colorize = COLOR_ENABLED();
  const origin = definition.source ?? { kind: 'local', path: '' };
  const header = colorize ? boldText(definition.name) : definition.name;
  const label = (text: string): string => (colorize ? dimText(text) : text);
  console.log(header);
  console.log(`  ${label('Source')}: ${origin.kind}${origin.path ? ` (${origin.path})` : ''}`);
  if (definition.command.kind === 'http') {
    console.log(`  ${label('Transport')}: http (${definition.command.url.href})`);
  } else {
    const renderedArgs = definition.command.args.length > 0 ? ` ${definition.command.args.join(' ')}` : '';
    console.log(`  ${label('Transport')}: stdio (${definition.command.command}${renderedArgs})`);
    console.log(`  ${label('CWD')}: ${definition.command.cwd}`);
  }
  if (definition.description) {
    console.log(`  ${label('Description')}: ${definition.description}`);
  }
  if (definition.auth) {
    console.log(`  ${label('Auth')}: ${definition.auth}`);
  }
  if (definition.bearerTokenEnv) {
    console.log(`  ${label('Bearer token env')}: ${definition.bearerTokenEnv}`);
  }
  if (definition.allowedTools !== undefined) {
    const rendered = definition.allowedTools.length > 0 ? definition.allowedTools.join(', ') : '<none>';
    console.log(`  ${label('Allowed tools')}: ${rendered}`);
  }
  if (definition.blockedTools !== undefined) {
    const rendered = definition.blockedTools.length > 0 ? definition.blockedTools.join(', ') : '<none>';
    console.log(`  ${label('Blocked tools')}: ${rendered}`);
  }
}

export function printImportSummary(importServers: ServerDefinition[]): void {
  if (importServers.length === 0) {
    return;
  }
  const colorize = COLOR_ENABLED();
  const grouped = new Map<string, string[]>();
  for (const server of importServers) {
    const sourcePath = server.source?.path ?? '<unknown>';
    const list = grouped.get(sourcePath) ?? [];
    list.push(server.name);
    grouped.set(sourcePath, list);
  }
  console.log('');
  const header = colorize
    ? boldText('Other sources available via --source import')
    : 'Other sources available via --source import';
  console.log(header);
  for (const [path, names] of grouped) {
    names.sort();
    const sample = names.slice(0, 3).join(', ');
    const suffix = names.length > 3 ? ', …' : '';
    const countLabel = `${names.length} server${names.length === 1 ? '' : 's'}`;
    const pathLabel = colorize ? dimText(path) : path;
    console.log(`  ${pathLabel} — ${countLabel} (${sample}${suffix})`);
  }
  const guidance = 'Use `mcporter config import <kind>` to copy them locally.';
  console.log(colorize ? dimText(guidance) : guidance);
}
