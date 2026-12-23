import { expectValue, readOption, takeTarget } from '../flag-utils.js';
import path from 'node:path';
import { resolveConfigPath, type ImportKind, type RawEntry } from '../../config.js';
import { pathsForImport, readExternalEntries } from '../../config-imports.js';
import { expandHome } from '../../env.js';
import { CliUsageError } from '../errors.js';
import { updateServers } from './shared.js';
import type { ConfigCliOptions } from './types.js';

interface ImportFlags {
  path?: string;
  filter?: string;
  copy?: boolean;
  format: 'text' | 'json';
}

export async function handleImportCommand(options: ConfigCliOptions, args: string[]): Promise<void> {
  const flags = extractImportFlags(args);
  const kind = takeTarget(args);
  if (!kind) {
    throw new CliUsageError('Usage: mcporter config import <kind>');
  }
  const rootDir = options.loadOptions.rootDir ?? process.cwd();
  const paths = flags.path ? [path.resolve(expandHome(flags.path))] : pathsForImport(kind as ImportKind, rootDir);
  const entries: Array<{ name: string; entry: RawEntry; source: string }> = [];
  const seenNames = new Set<string>();
  for (const candidate of paths) {
    const resolved = expandHome(candidate);
    const map = await readExternalEntries(resolved, { projectRoot: rootDir, importKind: kind as ImportKind });
    if (!map) {
      continue;
    }
    for (const [name, entry] of map) {
      if (flags.filter && !name.includes(flags.filter)) {
        continue;
      }
      if (seenNames.has(name)) {
        continue;
      }
      seenNames.add(name);
      entries.push({ name, entry, source: resolved });
    }
  }
  if (entries.length === 0) {
    console.log('No entries found.');
    return;
  }
  if (flags.format === 'json') {
    console.log(JSON.stringify({ entries }, null, 2));
  } else {
    for (const item of entries) {
      console.log(`${item.name} (${item.source})`);
    }
  }
  if (flags.copy) {
    const lockPath = resolveImportCopyTarget(options.loadOptions.configPath, rootDir);
    const configPath = await updateServers(options.loadOptions, lockPath, (servers) => {
      for (const { name, entry } of entries) servers[name] = entry;
    });
    console.log(`Copied ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} to ${configPath}`);
  }
}

function resolveImportCopyTarget(configPath: string | undefined, rootDir: string): string {
  if (configPath || process.env.MCPORTER_CONFIG) {
    return resolveConfigPath(configPath, rootDir).path;
  }
  return path.resolve(rootDir, 'config', 'mcporter.json');
}

function extractImportFlags(args: string[]): ImportFlags {
  const flags: ImportFlags = { format: 'text' };
  let index = 0;
  while (index < args.length) {
    const { flag: token, value: raw, width } = readOption(args, index);
    if (token === '--') break;
    switch (token) {
      case '--path':
      case '--filter': {
        const value = expectValue(token, raw, width);
        if (token === '--path') flags.path = value;
        else flags.filter = value;
        args.splice(index, width);
        continue;
      }
      case '--copy':
        flags.copy = true;
        args.splice(index, 1);
        continue;
      case '--json':
        flags.format = 'json';
        args.splice(index, 1);
        continue;
      default:
        index += 1;
        break;
    }
  }
  return flags;
}
