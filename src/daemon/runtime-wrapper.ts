import { MCPORTER_VERSION } from '../version.js';
import type { ServerDefinition } from '../config.js';
import { isKeepAliveServer } from '../lifecycle.js';
import type {
  CallOptions,
  ConnectOptions,
  ListResourcesOptions,
  ListToolsOptions,
  ReadResourceOptions,
  Runtime,
} from '../runtime.js';
import type { ServerMetadata } from './protocol.js';
import type { DaemonClient } from './client.js';

type BrokerClient = Pick<
  DaemonClient,
  | 'setDefinitions'
  | 'release'
  | 'getServerMetadata'
  | 'listTools'
  | 'callTool'
  | 'listResources'
  | 'readResource'
  | 'closeServer'
>;

interface KeepAliveRuntimeOptions {
  readonly daemonClient: BrokerClient | null;
  readonly keepAliveServers: Set<string>;
}

export function createKeepAliveRuntime(base: Runtime, options: KeepAliveRuntimeOptions): Runtime {
  if (!options.daemonClient || options.keepAliveServers.size === 0) {
    return base;
  }
  return new KeepAliveRuntime(base, options.daemonClient, options.keepAliveServers);
}

class KeepAliveRuntime implements Runtime {
  constructor(
    private readonly base: Runtime,
    private readonly daemon: BrokerClient,
    private readonly keepAliveServers: Set<string>
  ) {
    const info = base.getClientInfo?.();
    if (info) this.daemon.setDefinitions(base.getDefinitions(), info);
    else this.daemon.setDefinitions(base.getDefinitions());
  }

  getClientInfo(): { name: string; version: string } {
    return this.base.getClientInfo?.() ?? { name: 'mcporter', version: MCPORTER_VERSION };
  }

  listServers(): string[] {
    return this.base.listServers();
  }

  getDefinitions(): ServerDefinition[] {
    return this.base.getDefinitions();
  }

  getDefinition(server: string): ServerDefinition {
    return this.base.getDefinition(server);
  }

  registerDefinition(definition: ServerDefinition, options?: { overwrite?: boolean }): void {
    this.base.registerDefinition(definition, options);
    this.daemon.setDefinitions(this.base.getDefinitions(), this.base.getClientInfo?.());
    if (isKeepAliveServer(definition)) {
      this.keepAliveServers.add(definition.name);
    } else {
      this.keepAliveServers.delete(definition.name);
    }
  }

  async getInstructions(server: string): Promise<string | undefined> {
    return this.base.getInstructions?.(server);
  }

  async getServerMetadata(server: string, options?: ListToolsOptions): Promise<ServerMetadata> {
    if (this.keepAliveServers.has(server)) {
      this.assertBrokerOptions(options);
      return this.daemon.getServerMetadata({
        server,
        autoAuthorize: options?.autoAuthorize,
        allowCachedAuth: options?.allowCachedAuth,
        disableOAuth: options?.disableOAuth,
        timeoutMs: options?.timeoutMs,
      });
    }
    if (this.base.getServerMetadata) return this.base.getServerMetadata(server, options);
    const { client } = await this.base.connect(server, {
      ...options,
      disableOAuth: options?.autoAuthorize === false ? true : options?.disableOAuth,
    });
    return { instructions: client.getInstructions(), serverInfo: client.getServerVersion() };
  }

  private assertBrokerOptions(options?: { oauthSessionOptions?: unknown }): void {
    if (options?.oauthSessionOptions)
      throw new Error('Interactive OAuth sessions require explicit authentication outside the keep-alive runtime.');
  }

  async listTools(server: string, options?: ListToolsOptions): ReturnType<Runtime['listTools']> {
    if (this.keepAliveServers.has(server)) {
      this.assertBrokerOptions(options);
      return this.daemon.listTools({
        server,
        includeSchema: options?.includeSchema,
        autoAuthorize: options?.autoAuthorize,
        allowCachedAuth: options?.allowCachedAuth ?? true,
        disableOAuth: options?.disableOAuth,
        timeoutMs: options?.timeoutMs,
      }) as ReturnType<Runtime['listTools']>;
    }
    return this.base.listTools(server, options);
  }

  async callTool(server: string, toolName: string, options?: CallOptions): Promise<unknown> {
    if (this.keepAliveServers.has(server)) {
      return this.daemon.callTool({
        server,
        tool: toolName,
        args: options?.args,
        timeoutMs: options?.timeoutMs,
        disableOAuth: options?.disableOAuth,
      });
    }
    return this.base.callTool(server, toolName, options);
  }

  async listResources(server: string, options?: ListResourcesOptions): Promise<unknown> {
    const { allowCachedAuth, disableOAuth, ...params } = options ?? {};
    if (this.keepAliveServers.has(server)) {
      this.assertBrokerOptions(options);
      return this.daemon.listResources({ server, params, allowCachedAuth, disableOAuth });
    }
    return this.base.listResources(server, options);
  }

  async readResource(server: string, uri: string, options?: ReadResourceOptions): Promise<unknown> {
    if (this.keepAliveServers.has(server)) {
      this.assertBrokerOptions(options);
      return this.daemon.readResource({
        server,
        uri,
        allowCachedAuth: options?.allowCachedAuth,
        disableOAuth: options?.disableOAuth,
      });
    }
    return this.base.readResource(server, uri, options);
  }

  async connect(server: string, options?: ConnectOptions): ReturnType<Runtime['connect']> {
    if (this.keepAliveServers.has(server))
      throw new Error(
        'Raw connections are unavailable for broker-owned servers; use runtime operations or getServerMetadata.'
      );
    return this.base.connect(server, options);
  }

  async close(server?: string): Promise<void> {
    if (!server) {
      try {
        await this.daemon.release();
      } finally {
        await this.base.close();
      }
      return;
    }
    if (this.keepAliveServers.has(server)) {
      // Closing a single server is best effort. Releasing the whole view above still reports failures.
      await this.daemon.closeServer({ server }).catch(() => undefined);
      return;
    }
    await this.base.close(server);
  }
}
