import { readOption, takeTarget } from '../flag-utils.js';
import { loadServerDefinitions } from '../../config.js';
import type { ServerDefinition } from '../../config-schema.js';
import { CliUsageError } from '../errors.js';
import { dimText } from '../terminal.js';
import { printImportSummary, printServerSummary, serializeDefinition } from './render.js';
import { COLOR_ENABLED, logConfigLocations, resolveConfigLocations } from './shared.js';
import type { ConfigCliOptions } from './types.js';

interface ListFlags {
  format: 'text' | 'json';
  source: 'local' | 'import';
}

export async function handleListCommand(options: ConfigCliOptions, args: string[]): Promise<void> {
  const flags = extractListFlags(args);
  const filter = takeTarget(args);
  const servers = await loadServerDefinitions(options.loadOptions);
  const filtered = servers.filter(
    (server) => (server.source?.kind ?? 'local') === flags.source && (!filter || filterMatches(filter, server))
  );
  if (flags.format === 'json') {
    const payload = filtered.map(serializeDefinition);
    console.log(JSON.stringify({ servers: payload }, null, 2));
    return;
  }
  if (filtered.length === 0) {
    const message = 'No local servers match the provided filters.';
    console.log(COLOR_ENABLED() ? dimText(message) : message);
  }
  for (const server of filtered) printServerSummary(server);
  if (flags.source === 'local') {
    printImportSummary(servers.filter((server) => server.source?.kind === 'import'));
  }
  logConfigLocations(await resolveConfigLocations(options.loadOptions), { leadingNewline: true });
}

function extractListFlags(args: string[]): ListFlags {
  const flags: ListFlags = { format: 'text', source: 'local' };
  let index = 0;
  while (index < args.length) {
    const { flag: token, value, width } = readOption(args, index);
    if (token === '--') break;
    if (token === '--json') {
      flags.format = 'json';
      args.splice(index, 1);
      continue;
    }
    if (token === '--source') {
      if (value !== 'local' && value !== 'import') {
        throw new CliUsageError("--source must be either 'local' or 'import'.");
      }
      flags.source = value;
      args.splice(index, width);
      continue;
    }
    index += 1;
  }
  return flags;
}

function filterMatches(filter: string, server: ServerDefinition): boolean {
  if (filter.startsWith('source:')) {
    const origin = server.source?.kind ?? 'local';
    const importKind = server.source?.importKind;
    return `source:${origin}` === filter || (importKind !== undefined && `source:${importKind}` === filter);
  }
  if (filter.includes('*') || filter.includes('?')) {
    // Match substrings in bounded O(name.length * filter.length) time.
    // Each row records matching pattern prefixes ending at the current name position.
    let previous = Array.from({ length: filter.length + 1 }, () => false);
    previous[0] = true;
    for (let index = 1; index <= filter.length; index += 1) {
      previous[index] = filter[index - 1] === '*' && previous[index - 1] === true;
    }
    if (previous[filter.length]) return true;
    for (let offset = 0; offset < server.name.length; offset += 1) {
      const current = Array.from({ length: filter.length + 1 }, () => false);
      current[0] = true;
      for (let index = 1; index <= filter.length; index += 1) {
        const token = filter[index - 1];
        current[index] =
          token === '*'
            ? current[index - 1] === true || previous[index] === true
            : previous[index - 1] === true && (token === '?' || token === server.name[offset]);
      }
      if (current[filter.length]) return true;
      previous = current;
    }
    return false;
  }
  return server.name.includes(filter);
}
