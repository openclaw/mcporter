import type { ListToolsOptions, Runtime, ServerToolInfo } from '../runtime.js';
import { buildToolMetadataList, type ToolMetadata } from './generate/tools.js';

interface LoadToolMetadataOptions {
  includeSchema?: boolean;
  autoAuthorize?: boolean;
  allowCachedAuth?: boolean;
  disableOAuth?: boolean;
}

interface CachedToolList {
  tools: Promise<ServerToolInfo[]>;
  metadata: Map<string | undefined, Promise<ToolMetadata[]>>;
}

const runtimeCache = new WeakMap<Runtime, Map<string, CachedToolList>>();

function cacheKey(serverName: string, options: LoadToolMetadataOptions): string {
  const includeSchema = options.includeSchema !== false;
  const autoAuthorize = options.autoAuthorize !== false;
  const allowCachedAuth = options.allowCachedAuth !== false;
  const disableOAuth = options.disableOAuth === true;
  return `${serverName}::schema:${includeSchema ? '1' : '0'}::auth:${autoAuthorize ? '1' : '0'}::cached-auth:${allowCachedAuth ? '1' : '0'}::disable-oauth:${disableOAuth ? '1' : '0'}`;
}

function getToolList(runtime: Runtime, serverName: string, options: LoadToolMetadataOptions): CachedToolList {
  const key = cacheKey(serverName, options);
  let cache = runtimeCache.get(runtime);
  if (!cache) {
    cache = new Map();
    runtimeCache.set(runtime, cache);
  }
  const existing = cache.get(key);
  if (existing) {
    return existing;
  }
  const includeSchema = options.includeSchema !== false;
  const autoAuthorize = options.autoAuthorize !== false;
  const listOptions: ListToolsOptions = {
    includeSchema,
    autoAuthorize,
    allowCachedAuth: options.allowCachedAuth ?? true,
    disableOAuth: options.disableOAuth,
  };
  const tools = runtime.listTools(serverName, listOptions).catch((error) => {
    cache.delete(key);
    throw error;
  });
  const entry = { tools, metadata: new Map() };
  cache.set(key, entry);
  return entry;
}

export async function loadListedTools(
  runtime: Runtime,
  serverName: string,
  options: LoadToolMetadataOptions = {}
): Promise<ServerToolInfo[]> {
  return getToolList(runtime, serverName, options).tools;
}

export async function loadToolMetadata(
  runtime: Runtime,
  serverName: string,
  { toolName, ...options }: LoadToolMetadataOptions & { toolName?: string } = {}
): Promise<ToolMetadata[]> {
  const { tools, metadata } = getToolList(runtime, serverName, options);
  const existing = metadata.get(toolName);
  if (existing) return existing;
  const promise = tools
    .then((entries) => {
      const selected = toolName === undefined ? entries : entries.filter((entry) => entry.name === toolName);
      return buildToolMetadataList(selected, { sort: false, onCollision: 'skip' });
    })
    .catch((error) => {
      metadata.delete(toolName);
      throw error;
    });
  metadata.set(toolName, promise);
  return promise;
}
