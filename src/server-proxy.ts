import { isRecord } from './config/imports/shared.js';
import { createCallResult } from './result-utils.js';
import type { CallOptions, ListToolsOptions, Runtime, ServerToolInfo } from './runtime.js';
import { readSchemaCache, writeSchemaCache } from './schema-cache.js';

export type ToolCallOptions = CallOptions & { args?: unknown };
type ToolArguments = CallOptions['args'];

export type ServerProxy = {
  call(toolName: string, options?: ToolCallOptions): Promise<ReturnType<typeof createCallResult>>;
  listTools(options?: ListToolsOptions): Promise<ServerToolInfo[]>;
};

type ToolSchemaInfo = {
  schema: Record<string, unknown>;
  orderedKeys: string[];
  requiredKeys: string[];
  propertySet: Set<string>;
};

const KNOWN_OPTION_KEYS = new Set([
  'disableOAuth',
  'tailLog',
  'timeout',
  'timeoutMs',
  'stream',
  'streamLog',
  'mimeType',
  'metadata',
  'log',
]);

export interface ServerProxyOptions {
  readonly mapPropertyToTool?: (property: string | symbol) => string;
  readonly cacheSchemas?: boolean;
  readonly initialSchemas?: Record<string, unknown>;
}

function defaultToolNameMapper(propertyKey: string | symbol): string {
  if (typeof propertyKey !== 'string') {
    throw new TypeError('Tool name must be a string when using server proxy.');
  }
  return propertyKey.replace(/([a-z\d])([A-Z])/g, '$1-$2').toLowerCase();
}

function canonicalizeToolName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isProxyOptionKey(key: string): boolean {
  return key === 'args' || KNOWN_OPTION_KEYS.has(key);
}

type MetadataOptions = { autoAuthorize?: false; disableOAuth?: boolean };

function inferMetadataOptions(callArgs: unknown[]) {
  const options: MetadataOptions = {};
  const optionObjects = new Set<Record<string, unknown>>();

  for (const arg of callArgs) {
    if (!isRecord(arg) || arg.disableOAuth !== true) continue;
    const keys = Object.keys(arg);
    if (!keys.length || !keys.every(isProxyOptionKey)) continue;

    // A tool may itself declare disableOAuth. Only an explicit args envelope or
    // separate tool fields prove that this object is a proxy option bag.
    const hasToolArgs = callArgs.some(
      (other) =>
        isRecord(other) && (Object.hasOwn(other, 'args') || Object.keys(other).some((key) => !isProxyOptionKey(key)))
    );
    if (hasToolArgs) {
      options.disableOAuth = true;
      optionObjects.add(arg);
    } else if (callArgs.length > 1) {
      options.autoAuthorize = false;
    }
  }
  return { options, optionObjects };
}

function createToolSchemaInfo(schemaRaw: unknown): ToolSchemaInfo | undefined {
  if (!schemaRaw || typeof schemaRaw !== 'object') {
    return undefined;
  }
  const schema = schemaRaw as Record<string, unknown>;
  const propertiesRaw = schema.properties;
  const properties = propertiesRaw && typeof propertiesRaw === 'object' ? Object.keys(propertiesRaw) : [];
  const requiredKeys: string[] = Array.isArray(schema.required) ? schema.required : [];
  const propertySet = new Set([...requiredKeys, ...properties]);
  return { schema, orderedKeys: [...propertySet].filter((key) => typeof key === 'string'), requiredKeys, propertySet };
}

function applyDefaults(meta: ToolSchemaInfo, args?: ToolArguments): ToolArguments {
  const propertiesRaw = meta.schema.properties;
  if (!propertiesRaw || typeof propertiesRaw !== 'object') {
    return args;
  }

  const result = new Map(Object.entries(isRecord(args) ? args : {}));

  for (const [key, value] of Object.entries(propertiesRaw)) {
    if (value && typeof value === 'object' && 'default' in value && result.get(key) === undefined) {
      result.set(key, value.default);
    }
  }

  if (result.size === 0 && !isRecord(args)) {
    return args;
  }

  return Object.fromEntries(result);
}

function validateRequired(meta: ToolSchemaInfo, args?: ToolArguments): void {
  const missing = isRecord(args)
    ? meta.requiredKeys.filter((key) => !Object.hasOwn(args, key) || args[key] === undefined)
    : meta.requiredKeys;
  if (missing.length > 0) {
    throw new Error(`Missing required arguments: ${missing.join(', ')}`);
  }
}

function resolveCallOptions(
  toolName: string,
  callArgs: unknown[],
  optionObjects: Set<Record<string, unknown>>,
  schema: ToolSchemaInfo | undefined
): ToolCallOptions {
  const positional: unknown[] = [];
  const argsAccumulator = Object.create(null) as Record<string, unknown>;
  const optionsAccumulator = Object.create(null) as Record<string, unknown>;

  for (const arg of callArgs) {
    if (isRecord(arg)) {
      const keys = Object.keys(arg);
      const treatAsArgs =
        !optionObjects.has(arg) &&
        keys.length > 0 &&
        (schema
          ? keys.every((key) => schema.propertySet.has(key)) || keys.every((key) => !KNOWN_OPTION_KEYS.has(key))
          : keys.every((key) => !isProxyOptionKey(key)));

      Object.assign(treatAsArgs ? argsAccumulator : optionsAccumulator, arg);
    } else {
      positional.push(arg);
    }
  }

  let args = optionsAccumulator.args as ToolArguments;
  if (args !== undefined) delete optionsAccumulator.args;
  if (positional.length) {
    if (!schema) {
      // Schema-less calls have always passed positional arguments through as an array.
      args = positional as unknown as ToolArguments;
    } else {
      if (positional.length > schema.orderedKeys.length) {
        throw new Error(`Too many positional arguments for tool "${toolName}"`);
      }
      args = Object.fromEntries([
        ...Object.entries(isRecord(args) ? args : {}),
        ...schema.orderedKeys.slice(0, positional.length).map((key, index) => [key, positional[index]]),
      ]);
    }
  }
  if (Object.keys(argsAccumulator).length) {
    args = { ...(isRecord(args) ? args : {}), ...argsAccumulator };
  }
  if (schema) {
    args = applyDefaults(schema, args);
    validateRequired(schema, args);
  }
  return args === undefined ? { ...optionsAccumulator } : { ...optionsAccumulator, args };
}

export function createServerProxy(
  runtime: Runtime,
  serverName: string,
  mapOrOptions?: ((property: string | symbol) => string) | ServerProxyOptions,
  maybeOptions?: ServerProxyOptions
): ServerProxy {
  const options = typeof mapOrOptions === 'function' ? maybeOptions : mapOrOptions;
  const mapper = typeof mapOrOptions === 'function' ? mapOrOptions : options?.mapPropertyToTool;
  const mapPropertyToTool = typeof mapper === 'function' ? mapper : defaultToolNameMapper;
  const cacheSchemas = options?.cacheSchemas ?? true;
  const initialSchemas = options?.initialSchemas;

  const toolSchemaCache = new Map<string, ToolSchemaInfo>();
  const persistedSchemas = new Map<string, Record<string, unknown>>();
  const toolAliasMap = new Map<string, string>();
  const schemaFetches = new Map<string, Promise<void>>();
  let diskLoad: Promise<void> | null = null;
  let persistPromise: Promise<void> | null = null;
  let refreshPending = false;

  let definitionForCache: ReturnType<Runtime['getDefinition']> | undefined;
  if (cacheSchemas) {
    try {
      definitionForCache = runtime.getDefinition(serverName);
    } catch {
      definitionForCache = undefined;
    }
  }

  if (cacheSchemas && !initialSchemas && definitionForCache) {
    diskLoad = loadSchemasFromDisk(definitionForCache);
    refreshPending = true;
  }

  if (initialSchemas) {
    for (const [key, schemaRaw] of Object.entries(initialSchemas)) {
      storeSchema(key, schemaRaw);
    }
    persistPromise = persistSchemas();
  }

  async function consumePersist(): Promise<void> {
    if (!persistPromise) {
      return;
    }
    try {
      await persistPromise;
    } finally {
      persistPromise = null;
    }
  }

  // Unambiguous proxy options use cache-friendly OAuth suppression. Ambiguous
  // option-shaped arguments use an uncached no-authorize fetch so discovery
  // cannot launch OAuth or change the runtime's active connection posture.
  async function ensureMetadata(
    toolName: string,
    metadataOptions: MetadataOptions
  ): Promise<ToolSchemaInfo | undefined> {
    await consumePersist();
    const cached = toolSchemaCache.get(toolName);
    if (cached && !refreshPending) {
      return cached;
    }

    if (diskLoad) {
      try {
        await diskLoad;
      } finally {
        diskLoad = null;
      }
      if (toolSchemaCache.has(toolName) && !refreshPending) {
        return toolSchemaCache.get(toolName);
      }
    }

    const disableOAuth = metadataOptions.disableOAuth === true;
    const schemaFetchKey = disableOAuth
      ? 'disable-oauth'
      : metadataOptions.autoAuthorize === false
        ? 'no-authorize'
        : 'default';
    let schemaFetch = schemaFetches.get(schemaFetchKey);
    if (!schemaFetch) {
      const listToolsOptions = { includeSchema: true, ...metadataOptions };
      schemaFetch = runtime
        .listTools(serverName, listToolsOptions)
        .then((tools) => {
          for (const tool of tools) {
            storeSchema(tool.name, tool.inputSchema);
          }
          persistPromise = persistSchemas();
          refreshPending = false;
        })
        .catch((error) => {
          if (schemaFetches.get(schemaFetchKey) === schemaFetch) {
            schemaFetches.delete(schemaFetchKey);
          }
          throw error;
        });
      schemaFetches.set(schemaFetchKey, schemaFetch);
    }

    await schemaFetch;
    await consumePersist();
    return toolSchemaCache.get(toolName);
  }

  function storeSchema(key: string, schemaRaw: unknown) {
    const info = createToolSchemaInfo(schemaRaw);
    if (!info) {
      return;
    }
    const canonical = mapPropertyToTool(key);
    // Keep schemas under exact names; a mapped alias may name a different real tool.
    toolSchemaCache.set(key, info);
    for (const alias of [canonicalizeToolName(key), canonicalizeToolName(canonical)]) {
      if (!toolAliasMap.has(alias)) toolAliasMap.set(alias, key);
    }
    if (cacheSchemas && definitionForCache && isRecord(schemaRaw)) {
      persistedSchemas.set(key, schemaRaw);
    }
  }

  async function loadSchemasFromDisk(definition: ReturnType<Runtime['getDefinition']>): Promise<void> {
    try {
      const snapshot = await readSchemaCache(definition);
      if (!snapshot) {
        return;
      }
      for (const [key, schemaRaw] of Object.entries(snapshot.tools)) {
        storeSchema(key, schemaRaw);
      }
    } catch {
      // ignore cache read failures
    }
  }

  function persistSchemas(): Promise<void> | null {
    if (!cacheSchemas || !definitionForCache || persistedSchemas.size === 0) {
      return null;
    }
    const definition = definitionForCache;
    const snapshot = {
      updatedAt: new Date().toISOString(),
      tools: Object.fromEntries(persistedSchemas),
    };
    return writeSchemaCache(definition, snapshot).catch(() => {
      // best-effort persistence
    });
  }

  const base: ServerProxy = {
    call: async (toolName: string, callOptions?: ToolCallOptions) => {
      const result = await runtime.callTool(serverName, toolName, callOptions ?? {});
      return createCallResult(result);
    },
    listTools: (listOptions) => runtime.listTools(serverName, listOptions),
  };

  return new Proxy(base, {
    get(target, property, receiver) {
      if (Object.hasOwn(target, property)) {
        return Reflect.get(target, property, receiver);
      }
      // Stay non-thenable: `await proxy` or returning it from an async function must not call a tool named `then`.
      if (property === 'then') {
        return undefined;
      }
      const canonicalKey = typeof property === 'string' ? canonicalizeToolName(property) : undefined;
      function knownToolName() {
        if (!canonicalKey || typeof property !== 'string') return undefined;
        // Exact names take precedence over punctuation-insensitive aliases.
        if (mapPropertyToTool === defaultToolNameMapper && toolSchemaCache.has(property)) return property;
        return toolAliasMap.get(canonicalKey);
      }
      let resolvedToolName = knownToolName() ?? mapPropertyToTool(property);

      return async (...callArgs: unknown[]) => {
        const { options: metadataOptions, optionObjects } = inferMetadataOptions(callArgs);
        // Discovery is optional. A successful fetch may also have populated a new alias.
        let schemaInfo = await ensureMetadata(resolvedToolName, metadataOptions).catch(() => undefined);
        const alias = knownToolName();
        if (alias && alias !== resolvedToolName) {
          resolvedToolName = alias;
          schemaInfo = await ensureMetadata(alias, metadataOptions).catch(() => schemaInfo);
        }

        const finalOptions = resolveCallOptions(resolvedToolName, callArgs, optionObjects, schemaInfo);
        const result = await runtime.callTool(serverName, resolvedToolName, finalOptions);
        return createCallResult(result);
      };
    },
  });
}
