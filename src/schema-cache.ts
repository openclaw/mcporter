import path from 'node:path';
import type { ServerDefinition } from './config.js';
import { readJsonFile, writeJsonFile } from './fs-json.js';
import { mcporterDir } from './paths.js';

const SCHEMA_FILENAME = 'schema.json';

export interface SchemaCacheSnapshot {
  readonly updatedAt: string;
  readonly tools: Record<string, unknown>;
}

export function resolveSchemaCacheDir(definition: ServerDefinition): string {
  return definition.tokenCacheDir ?? path.join(mcporterDir('cache'), definition.name);
}

function resolveSchemaCachePath(definition: ServerDefinition): string {
  return path.join(resolveSchemaCacheDir(definition), SCHEMA_FILENAME);
}

export async function readSchemaCache(definition: ServerDefinition): Promise<SchemaCacheSnapshot | undefined> {
  const parsed = await readJsonFile<SchemaCacheSnapshot>(resolveSchemaCachePath(definition));
  return parsed?.tools && typeof parsed.tools === 'object' ? parsed : undefined;
}

export async function writeSchemaCache(definition: ServerDefinition, snapshot: SchemaCacheSnapshot): Promise<void> {
  await writeJsonFile(resolveSchemaCachePath(definition), snapshot);
}
