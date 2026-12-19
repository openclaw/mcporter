import { idleTimerDelay } from './idle-timer.js';
import {
  ownedProcessTree,
  awaitRetirement,
  ProcessObservationError,
  type ProcessIdentity,
} from './process-retirement.js';
import { MCPORTER_VERSION } from '../version.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';
import type { ServerDefinition } from '../config.js';
import { createRuntime, type Runtime } from '../runtime.js';
import type { ClientContext } from '../runtime/transport-types.js';
import { withRuntimeEnvironment } from '../runtime/environment.js';
import { createNonInteractiveElicitationResponder, NON_INTERACTIVE_ELICITATION_HINT } from '../runtime/elicitation.js';
import { isOAuthFlowError, resolveOAuthTimeoutFromEnv } from '../runtime/oauth.js';
import { filterTools, isToolAllowed } from '../tool-filters.js';
import { getChromeDevtoolsRelayDecision } from '../chrome-devtools-relay.js';
import { BrowserOwner, BrowserOwnerConflict } from './browser-owner.js';
import {
  connectionIdentity,
  isExistingChromeDefinition,
  type ResolvedServerDefinition,
} from './connection-identity.js';
import type { CallToolParams, DaemonRequest, ListToolsParams, StatusResult } from './protocol.js';
import { decodeView } from './view-codec.js';
import { authorizeBrokerDefinition } from './transport-authority.js';

interface View {
  definitions: Map<string, ResolvedServerDefinition>;
  lastUsed: number;
  active: number;
  clientInfo: { name: string; version: string };
}
interface Entry {
  id: string;
  definition: ServerDefinition;
  runtime: Promise<Runtime>;
  active: number;
  lastUsed: number;
  state: 'pending' | 'connected' | 'disconnected' | 'idle' | 'retirement-failed';
  chrome: boolean;
  connection?: Promise<ClientContext>;
  processes?: ProcessIdentity[];
  serial: Promise<unknown>;
  generation: number;
  clientInfo: { name: string; version: string };
  policy: { allowCachedAuth: boolean; disableOAuth: boolean };
  idleTimer?: NodeJS.Timeout;
  uncertain?: symbol;
  lastUncertain?: symbol;
}
const notices = new AsyncLocalStorage<Set<string>>();
const MAX_TRANSPORTS = 256;
/** Idle-retired, or left `pending` with no connection by a failed connect: nothing live to retire. */
const unconnected = (entry: Entry) => entry.state === 'idle' || (entry.state === 'pending' && !entry.connection);
export class BrokerError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

// This distinct type is created only by the view admission check. Downstream
// errors with the same code or properties must never authorize an operation replay.
export class ExpiredViewError extends BrokerError {
  constructor() {
    super('view_expired', 'Config view expired; register before a new operation.');
  }
}

export class DaemonBroker {
  readonly generation = randomUUID();
  private readonly views = new Map<string, View>();
  private readonly entries = new Map<string, Entry>();
  private readonly owner: BrowserOwner;
  private draining = false;
  private activeRequests = 0;
  constructor(canonical: readonly ServerDefinition[] = []) {
    this.owner = new BrowserOwner(canonical);
  }

  register(params: unknown): { view: string; generation: string } {
    this.expireViews();
    if (this.draining) throw new BrokerError('daemon_draining', 'Daemon is draining.');
    if (this.views.size >= 1024)
      throw new BrokerError('view_limit', 'Too many active config views; release abandoned clients.');
    const { definitions, clientInfo = { name: 'mcporter', version: MCPORTER_VERSION } } = decodeView(params);
    const view = randomUUID();
    this.views.set(view, {
      definitions: new Map(definitions.map((def) => [def.name, def])),
      lastUsed: Date.now(),
      active: 0,
      clientInfo,
    });
    return { view, generation: this.generation };
  }
  release(request: DaemonRequest): void {
    this.getView(request);
    this.views.delete(request.view!);
  }
  private getView(request: DaemonRequest): View {
    if (request.generation !== this.generation)
      throw new BrokerError(
        'daemon_generation_changed',
        'Daemon generation changed; register before a new operation. The request was not replayed.'
      );
    const view = this.views.get(request.view ?? '');
    if (!view) throw new ExpiredViewError();
    view.lastUsed = Date.now();
    return view;
  }
  async invokeWithNotices(request: DaemonRequest): Promise<{ result: unknown; notices: string[] }> {
    const messages = new Set<string>();
    const result = await notices.run(messages, () => this.invoke(request));
    return { result, notices: [...messages] };
  }
  private makeRuntime(definition: ServerDefinition, clientInfo: { name: string; version: string }): Promise<Runtime> {
    return withRuntimeEnvironment(definition.env ?? {}, () =>
      createRuntime({
        servers: [definition],
        clientInfo,
        logger: { info() {}, warn() {}, error() {} },
        oauthTimeoutMs: resolveOAuthTimeoutFromEnv(),
        elicitationHandler: createNonInteractiveElicitationResponder({
          onDecline: () => notices.getStore()?.add(NON_INTERACTIVE_ELICITATION_HINT),
        }).handler,
      })
    );
  }
  async invoke(request: DaemonRequest): Promise<unknown> {
    if (this.draining) throw new BrokerError('daemon_draining', 'Daemon is draining.');
    const view = this.getView(request);
    const params = request.params as CallToolParams &
      ListToolsParams & { uri?: string; params?: Record<string, unknown> };
    if (!params || typeof params.server !== 'string')
      throw new BrokerError('invalid_params', 'A view-local alias is required.');
    const viewDefinition = view.definitions.get(params.server);
    if (!viewDefinition) throw new BrokerError('server_not_in_view', 'Server is not authorized in this config view.');
    if (request.method === 'closeServer') return true;
    if (
      request.method === 'callTool' &&
      (typeof params.tool !== 'string' || !isToolAllowed(params.tool, viewDefinition))
    )
      throw new BrokerError(
        'tool_not_allowed',
        'Tool is not accessible in this config view (blocked by configuration).'
      );
    if (params.timeoutMs !== undefined && (!Number.isFinite(params.timeoutMs) || params.timeoutMs <= 0))
      throw new BrokerError('invalid_params', 'Invalid timeout.');
    const chrome = isExistingChromeDefinition(viewDefinition);
    if (chrome && JSON.stringify(view.clientInfo) !== JSON.stringify({ name: 'mcporter', version: MCPORTER_VERSION }))
      throw new BrowserOwnerConflict('existing Chrome requires the canonical MCP client identity');
    const definition = this.owner.reserve(viewDefinition);
    const identity = connectionIdentity(definition);
    view.active++;
    this.activeRequests++;
    try {
      const policy =
        definition.command.kind === 'stdio'
          ? { allowCachedAuth: true, disableOAuth: false }
          : {
              allowCachedAuth: params.allowCachedAuth ?? true,
              disableOAuth:
                params.disableOAuth === true ||
                ((request.method === 'listTools' || request.method === 'getServerMetadata') &&
                  params.autoAuthorize === false),
            };
      const key = `${identity}:${JSON.stringify(policy)}:${JSON.stringify(view.clientInfo)}`;
      let entry = this.entries.get(key);
      const recoveryUncertainty = entry?.lastUncertain;
      if (!entry && chrome) {
        // Invalid initial discovery must not evict an unrelated live session.
        try {
          await this.owner.resolveIdentity(definition, async (authenticate) => {
            if (this.entries.has(key)) return false;
            return (await authenticate()) && !this.entries.has(key);
          });
        } catch (error) {
          // A concurrent caller may have created the Chrome transport. Its
          // serialized operation below owns any subsequent upgrade or refusal.
          if (!this.entries.has(key)) throw error;
        }
        entry = this.entries.get(key);
      }
      // Each caller environment gets its own transport, so callers that have gone away leave theirs
      // behind; at capacity, retire an unused one rather than refusing every new caller.
      while (!entry && this.entries.size >= MAX_TRANSPORTS) {
        const reclaimed = await this.reclaimTransport(key);
        // Another caller may have created this identity or freed a slot while we waited.
        entry = this.entries.get(key);
        if (!reclaimed && !entry && this.entries.size >= MAX_TRANSPORTS)
          throw new BrokerError(
            'transport_limit',
            'Transport capacity reached; no transport can be safely reclaimed. Retry after active calls finish; ' +
              'if it persists, drain transports with daemon stop.'
          );
      }
      if (!entry) {
        const pooled = { ...definition, allowedTools: undefined, blockedTools: undefined };
        authorizeBrokerDefinition(
          pooled,
          chrome ? () => this.owner.resolveIdentity(definition) : undefined,
          chrome ? () => this.owner.relayDescriptor() : undefined
        );
        entry = {
          id: randomUUID(),
          definition: pooled,
          runtime: this.makeRuntime(pooled, view.clientInfo),
          active: 0,
          lastUsed: Date.now(),
          state: 'pending',
          chrome,
          serial: Promise.resolve(),
          generation: 1,
          policy,
          clientInfo: view.clientInfo,
        };
        this.entries.set(key, entry);
      }
      const target = entry;
      const run = () =>
        withRuntimeEnvironment(target.definition.env ?? {}, async () => {
          if (chrome && recoveryUncertainty !== target.lastUncertain)
            throw new BrowserOwnerConflict(
              'a preceding Chrome operation has an unknown outcome; check the page before making a new explicit request'
            );
          // Queued requests must still hold authority before any connection/recovery I/O.
          if (chrome)
            await this.owner.resolveIdentity(definition, async (authenticate) => {
              if (target.uncertain || target.state === 'retirement-failed')
                throw new BrowserOwnerConflict(
                  'the old Chrome transport has an unknown outcome or unverified retirement; drain and stop the daemon before reconnecting'
                );
              if (!(await authenticate())) return false;
              if (target.state !== 'idle') {
                try {
                  await this.retire(target);
                } catch (error) {
                  target.state = 'retirement-failed';
                  throw error;
                }
              }
              target.state = 'idle';
              return true;
            });
          // Reconnect is owned by this serialized generation, only after all old calls settle.
          if (target.state === 'retirement-failed')
            throw new BrokerError(
              'transport_retirement_failed',
              'Old transport retirement is unverified; no replacement was launched.'
            );
          if (target.state === 'disconnected' || target.state === 'idle') {
            try {
              if (target.state !== 'idle') await this.retire(target);
            } catch (error) {
              target.state = 'retirement-failed';
              throw error;
            }
            target.runtime = this.makeRuntime(target.definition, target.clientInfo);
            target.connection = undefined;
            target.processes = undefined;
            target.uncertain = undefined;
            target.generation++;
            target.state = 'pending';
          }
          const runtime = await target.runtime;
          if (!target.connection) {
            target.connection = runtime
              .connect(target.definition.name, policy)
              .then(async (context) => {
                const pid = (context.transport as { pid?: number }).pid;
                const generation = target.generation;
                const previous = context.client.onclose;
                context.client.onclose = () => {
                  if (target.generation === generation && target.state !== 'retirement-failed') {
                    target.state = 'disconnected';
                    if (target.chrome && !this.draining) {
                      target.serial = target.serial.then(async () => {
                        if (
                          this.draining ||
                          target.uncertain ||
                          target.generation !== generation ||
                          target.state !== 'disconnected'
                        )
                          return;
                        try {
                          await this.retire(target);
                          target.state = 'idle';
                        } catch {
                          target.state = 'retirement-failed';
                        }
                      });
                    }
                  }
                  previous?.();
                };
                target.state = 'connected';
                if (pid) {
                  try {
                    target.processes = await ownedProcessTree(pid);
                  } catch (error) {
                    throw new BrokerError(
                      'transport_retirement_failed',
                      error instanceof ProcessObservationError
                        ? error.message
                        : 'Transport ownership could not be verified; inspect it before recovery.'
                    );
                  }
                }
                return context;
              })
              .catch((error: unknown) => {
                target.connection = undefined;
                if (
                  error &&
                  typeof error === 'object' &&
                  'code' in error &&
                  error.code === 'transport_retirement_failed'
                )
                  target.state = 'retirement-failed';
                throw error;
              });
          }
          const context = await target.connection;
          // Runtime operations validate again after their own connect await, at SDK dispatch.
          const server = target.definition.name;
          try {
            switch (request.method) {
              case 'getServerMetadata': {
                if (chrome) await this.owner.resolveIdentity(definition);
                const info = context.client.getServerVersion();
                return {
                  instructions: context.client.getInstructions(),
                  serverInfo: info ? { name: info.name, version: info.version, title: info.title } : undefined,
                };
              }
              case 'callTool':
                return await runtime.callTool(server, params.tool, {
                  args: params.args,
                  timeoutMs: params.timeoutMs,
                  disableOAuth: policy.disableOAuth,
                });
              case 'listTools':
                return filterTools(
                  await runtime.listTools(server, {
                    includeSchema: params.includeSchema,
                    ...policy,
                    timeoutMs: params.timeoutMs,
                  }),
                  viewDefinition
                );
              case 'listResources':
                return await runtime.listResources(server, { ...params.params, ...policy });
              case 'readResource':
                if (typeof params.uri !== 'string') throw new BrokerError('invalid_params', 'Resource URI required.');
                return await runtime.readResource(server, params.uri, policy);
              default:
                throw new BrokerError('unknown_method', 'Unknown daemon operation.');
            }
          } catch (error) {
            const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
            if (
              code === SdkErrorCode.ConnectionClosed ||
              code === SdkErrorCode.NotConnected ||
              error instanceof SdkHttpError
            ) {
              target.state = 'disconnected';
              if (chrome) {
                target.lastUncertain = target.uncertain = Symbol('Chrome operation outcome unknown');
                throw new BrokerError(
                  'operation_outcome_unknown',
                  'The Chrome connection was lost; the operation may have completed. Check the page before repeating the action. The request was not replayed.'
                );
              }
            }
            if (code === SdkErrorCode.RequestTimeout || (error instanceof Error && error.message === 'Timeout')) {
              target.lastUncertain = target.uncertain = Symbol('operation outcome unknown');
              throw new BrokerError(
                'operation_timeout',
                'Operation timed out; outcome unknown. It was not replayed and the connection was retained.'
              );
            }
            if (isOAuthFlowError(error))
              throw new BrokerError(
                'oauth_flow_error',
                'Authorization failed. Authenticate this server explicitly; the operation was not replayed.'
              );
            throw error;
          }
        });
      // Serialize individual calls, preserving the server's shared MCP session state.
      target.active++;
      clearTimeout(target.idleTimer);
      const operation = target.serial.then(run, run);
      target.serial = operation.catch(() => {});
      try {
        return await operation;
      } finally {
        target.active--;
        target.lastUsed = Date.now();
        this.scheduleIdle(target);
      }
    } finally {
      view.active--;
      this.activeRequests--;
    }
  }
  status(): Pick<StatusResult, 'generation' | 'views' | 'servers' | 'browserOwner'> {
    this.expireViews();
    const entries = [...this.entries.values()];
    const owner = entries.find((entry) => entry.chrome);
    return {
      generation: this.generation,
      views: this.views.size,
      servers: entries.map((entry) => ({
        name: entry.id,
        connectionId: entry.id,
        connectionGeneration: entry.generation,
        connected: entry.state === 'connected',
        activeCalls: entry.active,
        lastUsedAt: entry.lastUsed,
        idleTimeoutMs:
          entry.definition.lifecycle?.mode === 'keep-alive' ? entry.definition.lifecycle.idleTimeoutMs : undefined,
        idleBlocked: entry.chrome ? 'browser-owner' : entry.uncertain ? 'unknown-outcome' : undefined,
        chromeDevtoolsRelay:
          (entry.chrome ? this.owner.discoveryDecision : undefined) ??
          getChromeDevtoolsRelayDecision(entry.definition.name),
      })),
      browserOwner: owner ? { connectionId: owner.id, state: owner.state } : undefined,
    };
  }
  async close(): Promise<void> {
    if (this.activeRequests > 0)
      throw new BrokerError('active_calls', 'Active calls are still running; wait for completion before stopping.');
    const unverified = () =>
      new BrokerError(
        'transport_retirement_failed',
        'Retirement is unverified; inspect the previous transport before stopping this owner.'
      );
    if ([...this.entries.values()].some((entry) => entry.state === 'retirement-failed' && !entry.processes))
      throw unverified();
    this.draining = true;
    for (const entry of this.entries.values()) {
      clearTimeout(entry.idleTimer);
      await entry.serial;
      if (entry.state === 'retirement-failed' && !entry.processes) throw unverified();
      if (entry.state !== 'idle') await this.retire(entry);
    }
    this.entries.clear();
    this.views.clear();
  }
  canIdleShutdown(): boolean {
    return (
      !this.draining &&
      this.activeRequests === 0 &&
      !this.owner.reserved &&
      [...this.entries.values()].every(
        (entry) => !entry.active && !entry.uncertain && entry.state !== 'retirement-failed'
      )
    );
  }
  /** Retires the least recently used transport without callers; idle (already retired) ones go first. */
  private async reclaimTransport(wanted: string): Promise<boolean> {
    // Stop as soon as the caller can proceed: its identity exists or a slot is free.
    const admitted = () => this.entries.has(wanted) || this.entries.size < MAX_TRANSPORTS;
    const reclaimable = (key: string, entry: Entry) =>
      this.entries.get(key) === entry &&
      !this.draining &&
      !entry.active &&
      !entry.chrome &&
      !entry.uncertain &&
      (entry.state === 'idle' || entry.state === 'connected' || entry.state === 'disconnected' || unconnected(entry));
    // Entries with nothing live go first, then the least recently used.
    const scan = () =>
      [...this.entries]
        .filter(([key, entry]) => reclaimable(key, entry))
        .toSorted(([, a], [, b]) => Number(unconnected(b)) - Number(unconnected(a)) || a.lastUsed - b.lastUsed);
    // A second scan picks up transports whose calls finished while concurrent reclaimers won ours.
    for (let pass = 0; pass < 2; pass++) {
      if (admitted()) return true;
      const candidates = scan();
      if (candidates.length === 0) break;
      for (const [key, entry] of candidates) {
        if (admitted()) return true;
        if (!reclaimable(key, entry)) continue;
        // Same serialized path as idle retirement; eligibility is rechecked once the entry's earlier
        // work has settled, so a rejoining caller, an unknown outcome or a failed retirement keeps it.
        const reclaimed = entry.serial.then(async () => {
          if (admitted() || !reclaimable(key, entry)) return false;
          clearTimeout(entry.idleTimer);
          if (entry.state !== 'idle') {
            entry.state = 'disconnected';
            try {
              await this.retire(entry);
            } catch {
              entry.state = 'retirement-failed';
              return false;
            }
            entry.state = 'idle';
          }
          if (entry.active || this.entries.get(key) !== entry) return false;
          this.entries.delete(key);
          return true;
        });
        entry.serial = reclaimed.catch(() => {});
        if (await reclaimed) return true;
      }
    }
    return admitted();
  }
  private async retire(entry: Entry): Promise<void> {
    await withRuntimeEnvironment(entry.definition.env ?? {}, async () => {
      await (await entry.runtime).close();
      if (entry.processes) await awaitRetirement(entry.processes);
    });
  }
  private scheduleIdle(entry: Entry): void {
    if (this.draining || entry.chrome || entry.active || entry.uncertain || entry.state === 'retirement-failed') return;
    const timeout =
      entry.definition.lifecycle?.mode === 'keep-alive' ? entry.definition.lifecycle.idleTimeoutMs : undefined;
    if (!timeout) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(
      () => {
        if (Date.now() - entry.lastUsed < timeout) {
          this.scheduleIdle(entry);
          return;
        }
        entry.serial = entry.serial.then(async () => {
          if (entry.active || this.draining) return;
          entry.state = 'disconnected';
          try {
            await this.retire(entry);
            entry.state = 'idle';
          } catch {
            entry.state = 'retirement-failed';
          }
        });
      },
      idleTimerDelay(timeout, entry.lastUsed)
    );
    entry.idleTimer.unref();
  }
  private expireViews(): void {
    const cutoff = Date.now() - 15 * 60_000;
    for (const [id, view] of this.views) if (!view.active && view.lastUsed < cutoff) this.views.delete(id);
  }
}
