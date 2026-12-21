import path from 'node:path';
import type { LoadConfigOptions, RawConfig } from '../../config.js';
import { listConfigLayerPaths, loadRawConfig, resolveConfigPath, writeRawConfig } from '../../config.js';
import type { ServerDefinition } from '../../config-schema.js';
import { pathExistsAsync } from '../../config/path-discovery.js';
import { withFileLock } from '../../fs-json.js';
import { mcporterConfigCandidates } from '../../paths.js';
import { CliUsageError } from '../errors.js';
import { chooseClosestIdentifier, renderIdentifierResolutionMessages } from '../identifier-helpers.js';
import { dimText, supportsAnsiColor } from '../terminal.js';

export const COLOR_ENABLED = (): boolean => Boolean(supportsAnsiColor && process.stdout.isTTY);

export type ConfigLocationSummary = {
  selectedPath?: string;
  selectedExists?: boolean;
  projectPath: string;
  projectExists: boolean;
  systemPath: string;
  systemExists: boolean;
};

export async function updateServers(
  options: LoadConfigOptions,
  target: string,
  edit: (servers: RawConfig['mcpServers'], configPath: string) => void
): Promise<string> {
  return withFileLock(target, async () => {
    const { config, path: configPath } = await loadOrCreateConfig({ ...options, configPath: target });
    const servers = { ...config.mcpServers };
    edit(servers, configPath);
    await writeRawConfig(configPath, { ...config, mcpServers: servers });
    return configPath;
  });
}

async function loadOrCreateConfig(loadOptions: LoadConfigOptions): Promise<{ config: RawConfig; path: string }> {
  try {
    return await loadRawConfig(loadOptions);
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') {
      throw error;
    }
    const resolved = resolveConfigPath(loadOptions.configPath, loadOptions.rootDir ?? process.cwd());
    return { config: { mcpServers: {} }, path: resolved.path };
  }
}

export async function resolveConfigLocations(loadOptions: LoadConfigOptions): Promise<ConfigLocationSummary> {
  const rootDir = loadOptions.rootDir ?? process.cwd();
  const explicitPath = loadOptions.configPath ?? process.env.MCPORTER_CONFIG;
  const selectedPath = explicitPath ? (await listConfigLayerPaths(loadOptions, rootDir))[0] : undefined;
  const projectPath = path.resolve(rootDir, 'config', 'mcporter.json');
  const projectExists = await pathExistsAsync(projectPath);
  const systemResolved = await resolveFirstExisting(mcporterConfigCandidates());
  return {
    ...(selectedPath ? { selectedPath, selectedExists: await pathExistsAsync(selectedPath) } : {}),
    projectPath,
    projectExists,
    systemPath: systemResolved.path,
    systemExists: systemResolved.exists,
  };
}

export function logConfigLocations(summary: ConfigLocationSummary, options?: { leadingNewline?: boolean }): void {
  const shouldAddNewline = options?.leadingNewline ?? true;
  if (shouldAddNewline) {
    console.log('');
  }
  if (summary.selectedPath) {
    console.log(`Selected config: ${formatPath(summary.selectedPath, summary.selectedExists ?? false)}`);
  }
  console.log(`Project config: ${formatPath(summary.projectPath, summary.projectExists)}`);
  console.log(`System config: ${formatPath(summary.systemPath, summary.systemExists)}`);
}

export function findServerNameWithFuzzyMatch(
  name: string,
  candidates: string[],
  logger: ((message: string) => void) | null = console.log
): string | null {
  if (candidates.includes(name)) {
    return name;
  }
  const resolution = chooseClosestIdentifier(name, candidates);
  if (!resolution) {
    return null;
  }
  const { auto, suggest } = renderIdentifierResolutionMessages({
    entity: 'server',
    attempted: name,
    resolution,
  });
  const message = auto ?? suggest;
  if (message && logger) {
    logger(dimText(message));
  }
  return resolution.kind === 'auto' ? resolution.value : null;
}

export function resolveServerDefinition(
  name: string,
  servers: ServerDefinition[],
  logger: ((message: string) => void) | null = console.log
): ServerDefinition {
  const resolved = findServerNameWithFuzzyMatch(
    name,
    servers.map((server) => server.name),
    logger
  );
  const match = servers.find((server) => server.name === resolved);
  if (!match) {
    throw new CliUsageError(`Unknown server '${name}'.`);
  }
  return match;
}

async function resolveFirstExisting(pathsToCheck: string[]): Promise<{ path: string; exists: boolean }> {
  for (const candidate of pathsToCheck) {
    if (await pathExistsAsync(candidate)) {
      return { path: candidate, exists: true };
    }
  }
  return { path: pathsToCheck[0] ?? '', exists: false };
}

function formatPath(targetPath: string, exists: boolean): string {
  return exists ? targetPath : `${targetPath} (missing)`;
}
