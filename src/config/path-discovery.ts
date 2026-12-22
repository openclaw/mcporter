import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CliUsageError } from '../cli/errors.js';
import type { LoadConfigOptions } from '../config-schema.js';
import { expandHome } from '../env.js';
import { mcporterConfigCandidates } from '../paths.js';

export interface ResolvedConfigPath {
  path: string;
  explicit: boolean;
}

function explicitConfigPath(configPath?: string): string | undefined {
  const selected = configPath ?? process.env.MCPORTER_CONFIG;
  if (selected === undefined) return undefined;
  const trimmed = selected.trim();
  if (!trimmed) {
    const source = configPath === undefined ? 'MCPORTER_CONFIG' : '--config';
    throw new CliUsageError(`${source} requires a non-blank path. Omit it to use config discovery.`);
  }
  return path.resolve(expandHome(trimmed));
}

export async function listConfigLayerPaths(
  options: LoadConfigOptions = {},
  rootDir: string = process.cwd()
): Promise<string[]> {
  const explicitPath = explicitConfigPath(options.configPath);
  if (explicitPath) return [explicitPath];

  const paths: string[] = [];
  const existingHome = mcporterConfigCandidates().find(pathExists);
  if (existingHome) {
    paths.push(existingHome);
  }

  const projectPath = path.resolve(rootDir, 'config', 'mcporter.json');
  if (pathExists(projectPath)) {
    paths.push(projectPath);
  }

  return paths;
}

export function resolveConfigPath(configPath: string | undefined, rootDir: string): ResolvedConfigPath {
  const explicitPath = explicitConfigPath(configPath);
  if (explicitPath) return { path: explicitPath, explicit: true };
  const projectPath = path.resolve(rootDir, 'config', 'mcporter.json');
  if (pathExists(projectPath)) {
    return { path: projectPath, explicit: false };
  }
  const existingHome = mcporterConfigCandidates().find(pathExists);
  return { path: existingHome ?? projectPath, explicit: false };
}

export function pathExists(filePath: string): boolean {
  try {
    fsSync.accessSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function pathExistsAsync(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
