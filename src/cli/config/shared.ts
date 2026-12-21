import path from 'node:path';
import type { LoadConfigOptions, RawConfig } from '../../config.js';
import { listConfigLayerPaths, loadRawConfig, resolveConfigPath } from '../../config.js';
import type { ServerDefinition } from '../../config-schema.js';
import { pathExistsAsync } from '../../config/path-discovery.js';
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

export function cloneConfig(config: RawConfig): RawConfig {
  return {
    ...config,
    mcpServers: config.mcpServers ? { ...config.mcpServers } : {},
    imports: config.imports ? [...config.imports] : undefined,
  };
}

export async function loadOrCreateConfig(loadOptions: LoadConfigOptions): Promise<{ config: RawConfig; path: string }> {
  try {
    const { config, path: configPath } = await loadRawConfig(loadOptions);
    return { config, path: configPath };
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      const rootDir = loadOptions.rootDir ?? process.cwd();
      const resolved = resolveConfigPath(loadOptions.configPath, rootDir);
      return { config: { mcpServers: {} }, path: resolved.path };
    }
    throw error;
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

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === code);
}
