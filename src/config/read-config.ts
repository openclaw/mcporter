import fs from 'node:fs/promises';
import path from 'node:path';
import { ZodError, type core } from 'zod';
import { CliUsageError } from '../cli/errors.js';
import { type LoadConfigOptions, type RawConfig, RawConfigSchema } from '../config-schema.js';
import { parseJsonBuffer } from './imports/shared.js';
import { listConfigLayerPaths, pathExistsAsync } from './path-discovery.js';

export type ConfigLayer = {
  config: RawConfig;
  path: string;
  explicit: boolean;
};

export async function loadConfigLayers(options: LoadConfigOptions, rootDir: string): Promise<ConfigLayer[]> {
  const explicit = Boolean(options.configPath ?? process.env.MCPORTER_CONFIG);
  const paths = await listConfigLayerPaths(options, rootDir);
  if (!paths.length) {
    // An empty project still gets the default editor imports.
    return [{ config: { mcpServers: {} }, path: path.resolve(rootDir, 'config', 'mcporter.json'), explicit: false }];
  }
  const layers: ConfigLayer[] = [];
  for (const file of paths) {
    layers.push({ config: await readConfigFile(file, explicit), path: file, explicit });
  }
  return layers;
}

const accessProblems = new Map([
  ['ENOENT', 'does not exist'],
  ['ENOTDIR', 'does not exist (a parent path is not a directory)'],
  ['EISDIR', 'is a directory, not a file'],
  ['EACCES', 'cannot be read (permission denied)'],
  ['EPERM', 'cannot be read (permission denied)'],
]);

export async function readConfigFile(configPath: string, explicit: boolean): Promise<RawConfig> {
  if (!explicit && !(await pathExistsAsync(configPath))) {
    return { mcpServers: {} };
  }
  try {
    const buffer = await fs.readFile(configPath, 'utf8');
    return RawConfigSchema.parse(parseJsonBuffer(buffer));
  } catch (error) {
    if (explicit && error instanceof Error && 'code' in error && typeof error.code === 'string') {
      const problem = accessProblems.get(error.code);
      if (problem) {
        const message = `Config file ${configPath} ${problem}. Check the --config path or MCPORTER_CONFIG.`;
        throw Object.assign(new CliUsageError(oneLine(message)), error, { cause: error, path: configPath });
      }
    }
    if (!explicit && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { mcpServers: {} };
    }
    if (!explicit && error instanceof SyntaxError) {
      warnConfigFallback(configPath, error);
      return { mcpServers: {} };
    }
    return rethrowConfigFileError(configPath, error);
  }
}

function oneLine(message: string): string {
  return message.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function rethrowConfigFileError(configPath: string, cause: unknown): never {
  let problem: string;
  if (cause instanceof SyntaxError) {
    problem = `is not valid JSON: ${cause.message}`;
  } else if (cause instanceof ZodError) {
    const problems = cause.issues.map((issue) => {
      const where = issue.path.join('.') || '(root)';
      return `${where}: ${describeConfigIssue(issue)}`;
    });
    problem = `is not a valid mcporter config: ${problems.join('; ')}`;
  } else {
    throw cause;
  }
  throw configStructureError(configPath, problem, cause);
}

export function configStructureError(configPath: string, problem: string, cause?: Error): CliUsageError {
  return Object.assign(new CliUsageError(oneLine(`Config file ${configPath} ${problem}.`)), {
    cause,
    path: configPath,
  });
}

function describeConfigIssue(issue: core.$ZodIssue): string {
  if (issue.code !== 'invalid_union' || !issue.errors.length) return issue.message;
  const options = issue.errors.map((branch) =>
    branch
      .map((nested) => {
        const reason = describeConfigIssue(nested).replace(/^Invalid input: /, '');
        return nested.path.length ? `${nested.path.join('.')}: ${reason}` : reason;
      })
      .join(', ')
  );
  return `${issue.message} (${options.join(' | ')})`;
}

const warnedConfigPaths = new Set<string>();

function warnConfigFallback(configPath: string, error: unknown): void {
  if (warnedConfigPaths.has(configPath)) {
    return;
  }
  warnedConfigPaths.add(configPath);
  const reason = error instanceof Error ? error.message : String(error);
  console.warn(oneLine(`[mcporter] Ignoring config at ${configPath}: ${reason}`));
}
