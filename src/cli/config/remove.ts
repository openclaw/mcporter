import { resolveConfigPath } from '../../config.js';
import { takeTarget } from '../flag-utils.js';
import { CliUsageError } from '../errors.js';
import { findServerNameWithFuzzyMatch, updateServers } from './shared.js';
import type { ConfigCliOptions } from './types.js';

export async function handleRemoveCommand(options: ConfigCliOptions, args: string[]): Promise<void> {
  const name = takeTarget(args);
  if (!name) {
    throw new CliUsageError('Usage: mcporter config remove <name>');
  }
  const rootDir = options.loadOptions.rootDir ?? process.cwd();
  const lockPath = resolveConfigPath(options.loadOptions.configPath, rootDir).path;
  let targetName = name;
  const configPath = await updateServers(options.loadOptions, lockPath, (servers, file) => {
    const matched = findServerNameWithFuzzyMatch(name, Object.keys(servers));
    if (!matched) {
      throw new CliUsageError(`Server '${name}' does not exist in ${file}.`);
    }
    targetName = matched;
    delete servers[matched];
  });
  console.log(`Removed '${targetName}' from ${configPath}`);
}
