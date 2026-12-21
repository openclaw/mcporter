import path from 'node:path';
import { resolveConfigPath } from './config/path-discovery.js';
import { loadConfigLayers, readConfigFile, type ConfigLayer } from './config/read-config.js';
import { pathsForImport, readExternalEntries } from './config-imports.js';
import { normalizeServerEntry } from './config-normalize.js';
import {
  DEFAULT_IMPORTS,
  type LoadConfigOptions,
  type RawConfig,
  type RawEntry,
  type ServerDefinition,
  type ServerSource,
  type VaultEncryptionPolicy,
} from './config-schema.js';
import { expandHome } from './env.js';
import { writeTextFileAtomic } from './fs-json.js';

export { listConfigLayerPaths, resolveConfigPath } from './config/path-discovery.js';
export type {
  ChromeDevtoolsRelayPolicy,
  CommandSpec,
  HttpCommand,
  ImportKind,
  LoadConfigOptions,
  ProtocolVersion,
  RawConfig,
  RawEntry,
  RawLifecycle,
  RefreshableBearerOptions,
  ServerDefinition,
  ServerLifecycle,
  ServerLoggingOptions,
  ServerSource,
  StdioCommand,
  VaultEncryptionPolicy,
} from './config-schema.js';

type LocalEntry = { raw: RawEntry; source: ServerSource; sources: ServerSource[] };

async function buildServerDefinitions(layers: ConfigLayer[], rootDir: string): Promise<ServerDefinition[]> {
  const merged = new Map<string, ServerDefinition | LocalEntry>();

  for (const layer of layers) {
    const preferred = layer.config.imports;
    const imports = preferred?.length
      ? [...preferred, ...DEFAULT_IMPORTS.filter((kind) => !preferred.includes(kind))]
      : (preferred ?? DEFAULT_IMPORTS);

    for (const importKind of imports) {
      for (const candidate of pathsForImport(importKind, rootDir)) {
        const resolved = expandHome(candidate);
        const entries = await readExternalEntries(resolved, { projectRoot: rootDir, importKind });
        if (!entries) continue;
        for (const [name, raw] of entries) {
          if (merged.has(name)) continue;
          const source: ServerSource = { kind: 'import', path: resolved, importKind };
          // A broken editor entry must leave room for the next import of the same name.
          try {
            merged.set(name, normalizeServerEntry(name, raw, path.dirname(resolved), source, [source]));
          } catch {
            continue;
          }
        }
      }
    }

    for (const [name, raw] of Object.entries(layer.config.mcpServers)) {
      const source: ServerSource = { kind: 'local', path: layer.path };
      // Resolve placeholders only for the winning local entry. A project can override a home entry.
      merged.set(name, { raw, source, sources: [source, ...(merged.get(name)?.sources ?? [])] });
    }
  }

  return Array.from(merged, ([name, entry]) =>
    'raw' in entry
      ? normalizeServerEntry(name, entry.raw, path.dirname(entry.source.path), entry.source, entry.sources)
      : entry
  );
}

export interface DaemonConfig {
  readonly idleTimeoutMs?: number;
}

export interface LoadedConfigSnapshot {
  readonly servers: ServerDefinition[];
  readonly daemon: DaemonConfig;
  readonly vaultEncryption: VaultEncryptionPolicy | undefined;
}

export async function loadConfigSnapshot(options: LoadConfigOptions = {}): Promise<LoadedConfigSnapshot> {
  const rootDir = options.rootDir ?? process.cwd();
  const layers = await loadConfigLayers(options, rootDir);
  const servers = await buildServerDefinitions(layers, rootDir);
  let idleTimeoutMs: number | undefined;
  let vaultEncryption: VaultEncryptionPolicy | undefined;
  for (const { config } of layers) {
    idleTimeoutMs = config.daemonIdleTimeoutMs ?? config.daemon_idle_timeout_ms ?? idleTimeoutMs;
    vaultEncryption = config.oauthVaultEncryption ?? vaultEncryption;
  }
  if (vaultEncryption !== undefined) {
    for (const server of servers) Object.assign(server, { oauthVaultEncryption: vaultEncryption });
  }
  return { servers, daemon: { idleTimeoutMs }, vaultEncryption };
}

export async function loadServerDefinitions(options: LoadConfigOptions = {}): Promise<ServerDefinition[]> {
  return (await loadConfigSnapshot(options)).servers;
}

export async function loadRawConfig(
  options: LoadConfigOptions = {}
): Promise<{ config: RawConfig; path: string; explicit: boolean }> {
  const rootDir = options.rootDir ?? process.cwd();
  const resolved = resolveConfigPath(options.configPath, rootDir);
  const config = await readConfigFile(resolved.path, resolved.explicit);
  return { config, ...resolved };
}

export async function writeRawConfig(targetPath: string, config: RawConfig): Promise<void> {
  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  await writeTextFileAtomic(targetPath, serialized);
}
