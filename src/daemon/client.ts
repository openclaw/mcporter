import { encodeViewDefinition } from './view-codec.js';
import { requestDaemon } from './socket-rpc.js';
import { normalizeSupportedJson } from '../json-precision.js';
import { readJsonFile, writeJsonFile } from '../fs-json.js';
import { randomUUID } from 'node:crypto';
import { isPreviousBoot, readBootIdentity, unverifiedRetirement } from './boot-identity.js';
import { loadServerDefinitions, type ServerDefinition } from '../config.js';
import { isKeepAliveServer } from '../lifecycle.js';
import {
  effectiveDefinition,
  isExistingChromeDefinition,
  type ResolvedServerDefinition,
} from './connection-identity.js';
import { secureDaemonDirectory } from './paths.js';
import { assertLegacyDrained } from './migration.js';
import {
  CHROME_DEVTOOLS_RELAY_RUNTIME_IDENTITY_VERSION,
  type ChromeDevtoolsRelayIdentityOptions,
} from '../chrome-devtools-relay.js';
import { isProcessRunning } from '../process-utils.js';
import { getDaemonMetadataPath, getDaemonSocketPath } from './paths.js';
import { DAEMON_PROTOCOL_VERSION, resolveProgressTiming } from './protocol.js';
import { waitForDaemonReady } from './startup-readiness.js';
import type {
  CallToolParams,
  CloseServerParams,
  DaemonRequest,
  DaemonRequestMethod,
  ListResourcesParams,
  ListToolsParams,
  ServerMetadata,
  ReadResourceParams,
  StatusResult,
} from './protocol.js';

export interface DaemonClientOptions {
  readonly configPath: string;
  readonly configExplicit?: boolean;
  readonly rootDir?: string;
  readonly chromeDevtoolsRelayIdentity?: ChromeDevtoolsRelayIdentityOptions;
}

const DEFAULT_DAEMON_TIMEOUT_MS = 30_000;

export interface DaemonPaths {
  readonly key: string;
  readonly socketPath: string;
  readonly metadataPath: string;
}

export function resolveDaemonPaths(_configPath: string): DaemonPaths {
  const key = 'user';
  return {
    key,
    socketPath: getDaemonSocketPath(key),
    metadataPath: getDaemonMetadataPath(key),
  };
}

class RenewViewError extends Error {
  readonly code = 'view_expired';
}

interface ViewEpoch {
  readonly definitions?: ServerDefinition[];
  readonly clientInfo?: { name: string; version: string };
  registrationParams?: Promise<{
    definitions: ResolvedServerDefinition[];
    clientInfo?: { name: string; version: string };
    relayIdentityVersion?: number;
    supportsBearerTokenEnv?: boolean;
    supportsHttpHeaders?: boolean;
    daemonGeneration?: string;
  }>;
  registration?: Promise<{ view: string; generation: string }>;
  active: number;
  drained?: () => void;
  release?: Promise<void>;
}

export class DaemonClient {
  private readonly socketPath: string;
  private readonly metadataPath: string;
  private startingPromise: Promise<StatusResult> | null = null;

  constructor(private readonly options: DaemonClientOptions) {
    const paths = resolveDaemonPaths(options.configPath);
    this.socketPath = paths.socketPath;
    this.metadataPath = paths.metadataPath;
  }

  async callTool(params: CallToolParams): Promise<unknown> {
    const normalizedParams: CallToolParams = { ...params, args: normalizeSupportedJson(params.args, 'args') };
    return this.invoke('callTool', normalizedParams, params.timeoutMs);
  }

  async listTools(params: ListToolsParams): Promise<unknown> {
    return this.invoke('listTools', params, params.timeoutMs);
  }

  async listResources(params: ListResourcesParams): Promise<unknown> {
    return this.invoke('listResources', params);
  }

  async readResource(params: ReadResourceParams): Promise<unknown> {
    return this.invoke('readResource', params);
  }

  async closeServer(params: CloseServerParams): Promise<void> {
    await this.invoke('closeServer', params);
  }

  async status(timeoutMs?: number): Promise<StatusResult | null> {
    return await this.readVerifiedStatus(timeoutMs);
  }

  async statusForStart(timeoutMs?: number): Promise<StatusResult | null> {
    return this.readVerifiedStatus(timeoutMs, true);
  }

  async stop(): Promise<void> {
    try {
      await this.sendRequest('stop', {});
    } catch (error) {
      if (isTransportError(error)) {
        return;
      }
      throw error;
    }
  }

  private epoch?: ViewEpoch;
  private readonly retiring = new Set<Promise<void>>();
  private definitions?: ServerDefinition[];
  private clientInfo?: { name: string; version: string };

  setDefinitions(definitions: readonly ServerDefinition[], clientInfo?: { name: string; version: string }): void {
    this.definitions = definitions.map(({ command, ...definition }) => ({
      ...structuredClone(definition),
      command:
        command.kind === 'http'
          ? { ...structuredClone({ ...command, url: undefined }), url: new URL(command.url) }
          : structuredClone(command),
    }));
    this.clientInfo = clientInfo ? { ...clientInfo } : undefined;
    if (this.epoch) void this.retire(this.epoch).catch(() => {});
  }

  private retire(epoch: ViewEpoch): Promise<void> {
    if (this.epoch === epoch) this.epoch = undefined;
    if (!epoch.release) {
      epoch.release = (async () => {
        if (epoch.active)
          await new Promise<void>((resolve) => {
            epoch.drained = resolve;
          });
        // Failed registration has no handle to release; its callers retain the original error.
        const handle = await epoch.registration?.catch(() => undefined);
        if (handle) {
          try {
            await this.sendRequest('releaseView', {}, undefined, handle);
          } catch (error) {
            // Expired views have already been removed by the broker.
            if (!(error instanceof RenewViewError)) throw error;
          }
        }
      })();
      this.retiring.add(epoch.release);
      void epoch.release.finally(() => this.retiring.delete(epoch.release!)).catch(() => {});
    }
    return epoch.release;
  }

  async release(): Promise<void> {
    if (this.epoch) void this.retire(this.epoch).catch(() => {});
    await Promise.all(this.retiring);
  }

  async getServerMetadata(params: ListToolsParams): Promise<ServerMetadata> {
    return this.invoke('getServerMetadata', params, params.timeoutMs);
  }

  private async invoke<T = unknown>(
    method: DaemonRequestMethod,
    params: { readonly server: string },
    timeoutMs?: number
  ): Promise<T> {
    const epoch = (this.epoch ??= { definitions: this.definitions, clientInfo: this.clientInfo, active: 0 });
    // Retain before registration or authenticated RPC establishment can yield to a replacement/close.
    epoch.active++;
    try {
      epoch.registrationParams ??= (async () => {
        const daemon = await this.ensureDaemonStatus(timeoutMs);
        const definitions =
          epoch.definitions ??
          (await loadServerDefinitions({
            configPath: this.options.configExplicit ? this.options.configPath : undefined,
            rootDir: this.options.rootDir,
          }));
        const effective = await Promise.all(
          definitions
            .filter(isKeepAliveServer)
            .map((definition) => effectiveDefinition(definition, process.env, 'view'))
        );
        return {
          definitions: effective.map(encodeViewDefinition),
          clientInfo: epoch.clientInfo,
          relayIdentityVersion: daemon.relayRuntimeIdentityVersion,
          supportsBearerTokenEnv: daemon.supportsBearerTokenEnv,
          supportsHttpHeaders: daemon.supportsHttpHeaders,
          daemonGeneration: daemon.generation,
        };
      })().catch((error) => {
        void this.retire(epoch).catch(() => {});
        throw error;
      });
      const {
        relayIdentityVersion,
        supportsBearerTokenEnv,
        supportsHttpHeaders,
        daemonGeneration,
        ...registrationParams
      } = await epoch.registrationParams;
      const target = registrationParams.definitions.find((definition) => definition.name === params.server);
      const needsBearerTokenEnv = target?.command.kind === 'http' && Boolean(target.bearerTokenEnv);
      if (needsBearerTokenEnv && !supportsBearerTokenEnv) {
        void this.retire(epoch).catch(() => {});
        throw new Error(
          "The running MCPorter daemon cannot apply bearerTokenEnv correctly. Wait for active calls to finish, run 'mcporter daemon stop', and retry with the updated client."
        );
      }
      const needsHttpHeaders =
        target?.command.kind === 'http' && Object.keys({ ...target.httpHeaders, ...target.envHttpHeaders }).length > 0;
      if (needsHttpHeaders && !supportsHttpHeaders) {
        void this.retire(epoch).catch(() => {});
        throw new Error(
          "The running MCPorter daemon cannot apply httpHeaders or envHttpHeaders. Wait for active calls to finish, run 'mcporter daemon stop', and retry with the updated client."
        );
      }
      const needsRelayOwner = target && isExistingChromeDefinition(target);
      if (needsRelayOwner && relayIdentityVersion !== CHROME_DEVTOOLS_RELAY_RUNTIME_IDENTITY_VERSION) {
        void this.retire(epoch).catch(() => {});
        throw new Error(
          "The running MCPorter daemon does not support listener-bound relay authentication. Wait for active calls to finish, run 'mcporter daemon stop', and retry with the updated client."
        );
      }
      const register = () => this.sendRequest<{ view: string; generation: string }>('registerView', registrationParams);
      const registration = (epoch.registration ??= register());
      let handle: { view: string; generation: string };
      try {
        handle = await registration;
      } catch (error) {
        void this.retire(epoch).catch(() => {});
        throw error;
      }
      if ((needsRelayOwner || needsBearerTokenEnv || needsHttpHeaders) && handle.generation !== daemonGeneration)
        throw Object.assign(new Error('Daemon generation changed before registration. The request was not replayed.'), {
          code: 'daemon_generation_changed',
        });
      try {
        return await this.sendRequest<T>(method, params, timeoutMs, handle);
      } catch (error) {
        if (!(error instanceof RenewViewError) || this.epoch !== epoch) throw error;
        // Compare the rejected registration so concurrent callers share one renewal.
        // Keep the resolved authority snapshot, and never replay after config replacement/close.
        if (epoch.registration === registration) epoch.registration = register();
        let renewed: { view: string; generation: string };
        try {
          renewed = await epoch.registration;
        } catch (registrationError) {
          void this.retire(epoch).catch(() => {});
          throw registrationError;
        }
        if (this.epoch !== epoch) throw error;
        if (renewed.generation !== handle.generation)
          throw Object.assign(
            new Error('Daemon generation changed during config view renewal; request not replayed.'),
            {
              code: 'daemon_generation_changed',
            }
          );
        // Deliberately outside the retry catch: repeated expiry gets no further replay.
        return await this.sendRequest<T>(method, params, timeoutMs, renewed);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'daemon_generation_changed' || code === 'view_expired' || isTransportError(error))
        void this.retire(epoch).catch(() => {});
      throw error;
    } finally {
      epoch.active--;
      if (!epoch.active) epoch.drained?.();
    }
  }

  async ensureDaemon(timeoutMs?: number): Promise<void> {
    await this.ensureDaemonStatus(timeoutMs);
  }

  private async ensureDaemonStatus(timeoutMs?: number): Promise<StatusResult> {
    await secureDaemonDirectory();
    await assertLegacyDrained();
    const current = await this.statusForStart(timeoutMs);
    if (current) {
      this.requirePrecisionCapability(current);
      return current;
    }
    this.startingPromise ??= (async () => {
      const { launchDaemonDetached } = await import('./launch.js');
      await launchDaemonDetached({
        configPath: this.options.configPath,
        metadataPath: this.metadataPath,
        socketPath: this.socketPath,
      });
      return await waitForDaemonReady(async (timeout) => {
        const ready = await this.readVerifiedStatus(timeout);
        if (ready) this.requirePrecisionCapability(ready);
        return ready;
      });
    })().finally(() => {
      this.startingPromise = null;
    });
    return await this.startingPromise;
  }

  private async readVerifiedStatus(timeoutMs?: number, starting = false): Promise<StatusResult | null> {
    // A live authenticated host can repair a damaged record. Only ENOENT means there was no record.
    const metadata = await readJsonFile<StatusResult | null>(this.metadataPath).catch(() => null);
    if (metadata && metadata.protocolVersion !== DAEMON_PROTOCOL_VERSION && isProcessRunning(metadata.pid))
      throw new Error('Incompatible daemon: upgrade clients and use deliberate daemon cutover.');
    let result: StatusResult;
    try {
      result = await this.sendRequest<StatusResult>('status', {}, timeoutMs);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (metadata !== undefined && (code === 'ENOENT' || code === 'ECONNREFUSED')) {
        if (!starting && (!metadata || !isProcessRunning(metadata.pid))) return null;
        if (isPreviousBoot(metadata, this.socketPath, await readBootIdentity(this.metadataPath))) return null;
        throw new Error(unverifiedRetirement, { cause: error });
      }
      if (isTransportError(error) && metadata === undefined) return null;
      throw error;
    }
    if (
      result.socketPath !== this.socketPath ||
      result.protocolVersion !== DAEMON_PROTOCOL_VERSION ||
      !result.generation ||
      !isProcessRunning(result.pid)
    )
      throw new Error('Incompatible or unverified daemon; no restart attempted.');
    if (!metadata || metadata.pid !== result.pid) await writeJsonFile(this.metadataPath, result);
    return result;
  }

  private requirePrecisionCapability(result: StatusResult): void {
    if (result.numericPrecision !== 'reject-unsupported')
      throw new Error(
        'Daemon predates numeric precision checks. Drain active calls, run "mcporter daemon stop", and retry. No tool call was sent.'
      );
  }

  private async sendRequest<T>(
    method: DaemonRequestMethod,
    params: unknown,
    timeoutOverrideMs?: number,
    handle?: { view: string; generation: string }
  ): Promise<T> {
    const progressTiming = resolveProgressTiming(resolveDaemonTimeout(timeoutOverrideMs));
    const request: DaemonRequest = {
      id: randomUUID(),
      ...handle,
      method,
      params,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      progressIntervalMs: progressTiming.progressIntervalMs,
    };
    const parsed = await requestDaemon<T>(this.socketPath, request, progressTiming.idleTimeoutMs);
    for (const notice of parsed.notices ?? []) {
      console.warn(`[mcporter] ${notice}`);
    }
    if (!parsed.ok) {
      const message = parsed.error?.message ?? 'Daemon error';
      const error =
        parsed.error?.code === 'view_expired' && parsed.error.retry === 'renew_view'
          ? new RenewViewError(message)
          : new Error(message);
      (error as NodeJS.ErrnoException).code = parsed.error?.code;
      throw error;
    }
    return parsed.result as T;
  }
}

function isTransportError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ETIMEDOUT' || code === 'ECONNRESET';
}

function resolveDaemonTimeout(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return override;
  }
  const raw = process.env.MCPORTER_DAEMON_TIMEOUT_MS;
  if (!raw) {
    return DEFAULT_DAEMON_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_DAEMON_TIMEOUT_MS;
  }
  return parsed;
}
