#!/usr/bin/env node
import { helpTarget, parseCliArguments } from './cli/arguments.js';
import { buildGlobalContext } from './cli/cli-factory.js';
import { inferCommandRouting } from './cli/command-inference.js';
import { CliUsageError } from './cli/errors.js';
import { isVersionToken, printHelp, printVersion } from './cli/help-output.js';
import { logError, logWarn } from './cli/logger-context.js';
import { DEBUG_HANG, dumpActiveHandles, terminateChildProcesses } from './cli/runtime-debug.js';
import { beforeSeparator } from './cli/flag-utils.js';
import { resolveConfigPath } from './config/path-discovery.js';
import { configureAutoSelectFamilyAttemptTimeout } from './network-family-autoselection.js';
import type { Runtime, RuntimeOptions } from './runtime.js';
import { createInteractiveElicitationResponder } from './runtime/elicitation.js';

export { parseCallArguments } from './cli/call-arguments.js';
export { extractListFlags } from './cli/list-flags.js';
export { resolveCallTimeout, STDOUT_FLUSH_TIMEOUT_MS } from './cli/timeouts.js';

import { STDOUT_FLUSH_TIMEOUT_MS } from './cli/timeouts.js';

configureAutoSelectFamilyAttemptTimeout();

const FORCE_EXIT_GRACE_MS = 50;
const DAEMON_FAST_PATH_SERVERS = new Set(['chrome-devtools', 'mobile-mcp', 'playwright']);

function handleStdioError(error: Error): void {
  if ((error as NodeJS.ErrnoException).code === 'EPIPE') {
    return;
  }
  throw error;
}

function installStdioErrorHandlers(): void {
  process.stdout.on('error', handleStdioError);
  process.stderr.on('error', handleStdioError);
}

function flushWriteStreamForExit(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (!stream.writable || stream.destroyed || stream.writableEnded) {
      resolve();
      return;
    }
    stream.write('', () => {
      resolve();
    });
  });
}

function flushStdioThenForceExit(): void {
  let exited = false;
  const exit = () => {
    if (exited) {
      return;
    }
    exited = true;
    process.exit(process.exitCode ?? 0);
  };
  const fallback = setTimeout(exit, STDOUT_FLUSH_TIMEOUT_MS);
  fallback.unref?.();
  void Promise.allSettled([flushWriteStreamForExit(process.stdout), flushWriteStreamForExit(process.stderr)]).then(
    () => {
      clearTimeout(fallback);
      exit();
    }
  );
}

export async function handleAuth(
  ...args: Parameters<typeof import('./cli/auth-command.js').handleAuth>
): ReturnType<typeof import('./cli/auth-command.js').handleAuth> {
  const { handleAuth: imported } = await import('./cli/auth-command.js');
  return imported(...args);
}

export async function printAuthHelp(): Promise<void> {
  const { printAuthHelp: imported } = await import('./cli/auth-command.js');
  imported();
}

export async function handleCall(
  ...args: Parameters<typeof import('./cli/call-command.js').handleCall>
): ReturnType<typeof import('./cli/call-command.js').handleCall> {
  const { handleCall: imported } = await import('./cli/call-command.js');
  return imported(...args);
}

export async function handleGenerateCli(
  ...args: Parameters<typeof import('./cli/generate-cli-runner.js').handleGenerateCli>
): ReturnType<typeof import('./cli/generate-cli-runner.js').handleGenerateCli> {
  const { handleGenerateCli: imported } = await import('./cli/generate-cli-runner.js');
  return imported(...args);
}

export async function handleInspectCli(
  ...args: Parameters<typeof import('./cli/inspect-cli-command.js').handleInspectCli>
): ReturnType<typeof import('./cli/inspect-cli-command.js').handleInspectCli> {
  const { handleInspectCli: imported } = await import('./cli/inspect-cli-command.js');
  return imported(...args);
}

export async function handleList(
  ...args: Parameters<typeof import('./cli/list-command.js').handleList>
): ReturnType<typeof import('./cli/list-command.js').handleList> {
  const { handleList: imported } = await import('./cli/list-command.js');
  return imported(...args);
}

export async function handleResource(
  ...args: Parameters<typeof import('./cli/resource-command.js').handleResource>
): ReturnType<typeof import('./cli/resource-command.js').handleResource> {
  const { handleResource: imported } = await import('./cli/resource-command.js');
  return imported(...args);
}

async function printCommandHelp([command, subcommand]: string[]): Promise<void> {
  switch (command) {
    case 'config':
      return (await import('./cli/config/help.js')).printConfigHelp(subcommand);
    case 'daemon':
      return (await import('./cli/daemon-command.js')).printDaemonHelp(subcommand);
    case 'vault':
      return (await import('./cli/vault-command.js')).printVaultHelp(subcommand);
    case 'serve':
      return (await import('./cli/serve-command.js')).printServeHelp();
    case 'list':
      return (await import('./cli/list-command.js')).printListHelp();
    case 'call':
      return (await import('./cli/call-command.js')).printCallHelp();
    case 'auth':
      return (await import('./cli/auth-command.js')).printAuthHelp();
    case 'resource':
      return (await import('./cli/resource-command.js')).printResourceHelp();
    case 'record':
    case 'replay':
      return (await import('./cli/record-replay-command.js')).printRecordReplayHelp(command);
    case 'generate-cli':
      return (await import('./cli/generate-cli-runner.js')).printGenerateCliHelp();
    case 'inspect-cli':
      return (await import('./cli/inspect-cli-command.js')).printInspectCliHelp();
    case 'emit-ts':
      return (await import('./cli/emit-ts-command.js')).printEmitTsHelp();
    default:
      return printHelp();
  }
}

export async function runCli(argv: string[]): Promise<void> {
  const help = helpTarget(argv);
  if (help) {
    await printCommandHelp(help);
    process.exitCode = 0;
    return;
  }
  const { args, globalFlags } = parseCliArguments(argv);
  if (args.length === 0) {
    printHelp();
    process.exit(1);
    return;
  }

  const context = buildGlobalContext(globalFlags);
  if ('exit' in context) {
    process.exit(context.code);
    return;
  }
  const { runtimeOptions } = context;
  const command = args.shift()!;

  if (isVersionToken(command)) {
    await printVersion();
    return;
  }

  // Early-exit command handlers that don't require runtime inference.
  if (command === 'generate-cli') {
    const { handleGenerateCli: importedHandleGenerateCli } = await import('./cli/generate-cli-runner.js');
    await importedHandleGenerateCli(args, globalFlags);
    return;
  }
  if (command === 'inspect-cli') {
    const { handleInspectCli: importedHandleInspectCli } = await import('./cli/inspect-cli-command.js');
    await importedHandleInspectCli(args);
    return;
  }
  const rootOverride = runtimeOptions.rootDir;
  const configResolution = resolveConfigPath(globalFlags['--config'], rootOverride ?? process.cwd());
  const configPath = configResolution.explicit ? configResolution.path : undefined;
  const interactiveElicitation =
    process.stdin.isTTY && process.stderr.isTTY && !isReplayModeActive()
      ? createInteractiveElicitationResponder()
      : undefined;
  const runtimeOptionsWithPath: RuntimeOptions = {
    ...runtimeOptions,
    configPath,
    ...(interactiveElicitation ? { elicitationHandler: interactiveElicitation.handler } : {}),
  };

  if (command === 'daemon') {
    const { handleDaemonCli } = await import('./cli/daemon-command.js');
    await handleDaemonCli(args, {
      configPath: configResolution.path,
      configExplicit: configResolution.explicit,
      rootDir: rootOverride,
    });
    return;
  }

  if (command === 'serve') {
    const { handleServeCli } = await import('./cli/serve-command.js');
    await handleServeCli(args, {
      configPath: configResolution.path,
      configExplicit: configResolution.explicit,
      rootDir: rootOverride,
    });
    return;
  }

  if (command === 'record' || command === 'replay') {
    const { handleRecordReplayCli } = await import('./cli/record-replay-command.js');
    await handleRecordReplayCli(command, args);
    return;
  }

  if (command === 'config') {
    const { handleConfigCli } = await import('./cli/config-command.js');
    await handleConfigCli(
      {
        loadOptions: { configPath, rootDir: rootOverride },
        invokeAuth: (authArgs) => invokeAuthCommand(runtimeOptionsWithPath, authArgs),
      },
      args
    );
    return;
  }

  if (command === 'emit-ts') {
    const [{ createRuntime }, { handleEmitTs }] = await Promise.all([
      import('./runtime.js'),
      import('./cli/emit-ts-command.js'),
    ]);
    const runtime = await createRuntime(runtimeOptionsWithPath);
    try {
      await handleEmitTs(runtime, args);
    } finally {
      await runtime.close().catch(() => {});
    }
    return;
  }

  if (await maybeHandleDaemonFastCall(command, args, configResolution, rootOverride)) {
    return;
  }

  const [{ createRuntime }, { DaemonClient }, { createKeepAliveRuntime }, { isKeepAliveServer }] = await Promise.all([
    import('./runtime.js'),
    import('./daemon/client.js'),
    import('./daemon/runtime-wrapper.js'),
    import('./lifecycle.js'),
  ]);
  const baseRuntime = await createRuntime(runtimeOptionsWithPath);
  const recordReplayModeActive = isRecordReplayModeActive();
  const keepAliveServers = recordReplayModeActive
    ? new Set<string>()
    : new Set(
        baseRuntime
          .getDefinitions()
          .filter(isKeepAliveServer)
          .map((entry) => entry.name)
      );
  const daemonClient =
    !recordReplayModeActive && keepAliveServers.size > 0
      ? new DaemonClient({
          configPath: configResolution.path,
          configExplicit: configResolution.explicit,
          rootDir: rootOverride,
        })
      : null;
  const runtime = createKeepAliveRuntime(baseRuntime, { daemonClient, keepAliveServers });

  let primaryError: unknown;
  try {
    const inference = inferCommandRouting(command, args, runtime.getDefinitions());
    if (inference.kind === 'abort') {
      process.exitCode = inference.exitCode;
      return;
    }
    const resolvedCommand = inference.command;
    const resolvedArgs = inference.args;

    if (resolvedCommand === 'list') {
      const { handleList: importedHandleList } = await import('./cli/list-command.js');
      await importedHandleList(runtime, resolvedArgs);
      return;
    }

    if (resolvedCommand === 'call') {
      const { handleCall: runHandleCall } = await import('./cli/call-command.js');
      await runHandleCall(runtime, resolvedArgs);
      return;
    }

    if (resolvedCommand === 'auth') {
      const { handleAuth: importedHandleAuth } = await import('./cli/auth-command.js');
      await importedHandleAuth(runtime, resolvedArgs, { oauthTimeoutMs: runtimeOptionsWithPath.oauthTimeoutMs });
      return;
    }

    if (resolvedCommand === 'vault') {
      const { handleVault } = await import('./cli/vault-command.js');
      await handleVault(runtime, resolvedArgs);
      return;
    }

    if (resolvedCommand === 'resource' || resolvedCommand === 'resources') {
      const { handleResource: importedHandleResource } = await import('./cli/resource-command.js');
      await importedHandleResource(runtime, resolvedArgs);
      return;
    }

    printHelp(`Unknown command '${resolvedCommand}'.`);
    process.exit(1);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    await closeRuntimeAfterCommand(runtime, { suppressReplayCloseError: primaryError !== undefined });
  }
}

async function closeRuntimeAfterCommand(
  runtime: Runtime,
  options: { readonly suppressReplayCloseError?: boolean } = {}
): Promise<void> {
  const closeStart = Date.now();
  let closeError: unknown;
  if (DEBUG_HANG) {
    logWarn('[debug] beginning runtime.close()');
    dumpActiveHandles('before runtime.close');
  }
  try {
    await runtime.close();
    if (DEBUG_HANG) {
      const duration = Date.now() - closeStart;
      logWarn(`[debug] runtime.close() completed in ${duration}ms`);
      dumpActiveHandles('after runtime.close');
    }
  } catch (error) {
    if (DEBUG_HANG) {
      logError('[debug] runtime.close() failed', error);
    }
    if (isReplayModeActive() && !options.suppressReplayCloseError) {
      closeError = error;
    }
  } finally {
    terminateChildProcesses('runtime.finally');
    // Force an exit after cleanup as a final guard against lingering third-party handles.
    // Opt out by exporting MCPORTER_NO_FORCE_EXIT=1.
    const disableForceExit = process.env.MCPORTER_NO_FORCE_EXIT === '1';
    const shouldForceExit = !disableForceExit || process.env.MCPORTER_FORCE_EXIT === '1';
    const scheduleForcedExit = () => {
      if (shouldForceExit) {
        setTimeout(flushStdioThenForceExit, FORCE_EXIT_GRACE_MS);
      }
    };
    if (DEBUG_HANG) {
      dumpActiveHandles('after terminateChildProcesses');
      scheduleForcedExit();
    } else {
      setImmediate(scheduleForcedExit);
    }
  }
  if (closeError) {
    throw closeError;
  }
}

function isRecordReplayModeActive(): boolean {
  return Boolean(process.env.MCPORTER_RECORD || process.env.MCPORTER_REPLAY);
}

function isReplayModeActive(): boolean {
  return Boolean(!process.env.MCPORTER_RECORD && process.env.MCPORTER_REPLAY);
}

export const __cliInternals = {
  flushStdioThenForceExit,
  flushWriteStreamForExit,
  handleStdioError,
  installStdioErrorHandlers,
  wrapperArgsBeforeSeparator: beforeSeparator,
};

// main parses CLI flags and dispatches to list/call commands.
async function main(): Promise<void> {
  await runCli(process.argv.slice(2));
}

if (process.env.MCPORTER_DISABLE_AUTORUN !== '1') {
  installStdioErrorHandlers();
  main().catch((error) => {
    if (error instanceof CliUsageError) {
      logError(error.message);
      process.exit(1);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    logError(message, error instanceof Error ? error : undefined);
    process.exit(1);
  });
}

async function invokeAuthCommand(runtimeOptions: RuntimeOptions, args: string[]): Promise<void> {
  const [{ createRuntime }, { handleAuth: importedHandleAuth }] = await Promise.all([
    import('./runtime.js'),
    import('./cli/auth-command.js'),
  ]);
  const runtime = await createRuntime(runtimeOptions);
  try {
    await importedHandleAuth(runtime, args, { oauthTimeoutMs: runtimeOptions.oauthTimeoutMs });
  } finally {
    await runtime.close().catch(() => {});
  }
}

async function maybeHandleDaemonFastCall(
  command: string,
  args: string[],
  configResolution: { path: string; explicit: boolean },
  rootDir: string | undefined
): Promise<boolean> {
  if (isRecordReplayModeActive()) {
    return false;
  }
  const callArgs = resolveDaemonFastCallArgs(command, args);
  if (!callArgs) {
    return false;
  }
  const server = resolveExplicitCallServer(callArgs);
  if (!server || !DAEMON_FAST_PATH_SERVERS.has(server) || isFastPathKeepAliveDisabled(server)) {
    return false;
  }
  if (await maybeHandleSimpleDaemonFastCall(callArgs, configResolution, rootDir)) {
    return true;
  }
  const [{ DaemonClient }, { handleCall: importedHandleCall }] = await Promise.all([
    import('./daemon/client.js'),
    import('./cli/call-command.js'),
  ]);
  const daemonClient = new DaemonClient({
    configPath: configResolution.path,
    configExplicit: configResolution.explicit,
    rootDir,
  });
  await importedHandleCall(createDaemonOnlyRuntime(daemonClient), callArgs);
  return true;
}

async function maybeHandleSimpleDaemonFastCall(
  callArgs: string[],
  configResolution: { path: string; explicit: boolean },
  rootDir: string | undefined
): Promise<boolean> {
  const [{ parseCallArguments }, { resolveServerCallTimeout }] = await Promise.all([
    import('./cli/call-arguments.js'),
    import('./cli/timeouts.js'),
  ]);
  let parsed: ReturnType<typeof parseCallArguments>;
  try {
    parsed = parseCallArguments([...callArgs]);
  } catch {
    return false;
  }
  if (
    !parsed.server ||
    !parsed.tool ||
    parsed.ephemeral ||
    parsed.tailLog ||
    parsed.saveImagesDir ||
    (parsed.positionalArgs?.length ?? 0) > 0 ||
    parsed.schemaStringCoercionCandidates ||
    parsed.schemaArrayCoercionCandidates ||
    (parsed.genericLongFlagArguments?.length ?? 0) > 0
  ) {
    return false;
  }

  const [{ DaemonClient }, { wrapCallResult }, { printCallOutput }] = await Promise.all([
    import('./daemon/client.js'),
    import('./result-utils.js'),
    import('./cli/output-utils.js'),
  ]);
  const daemonClient = new DaemonClient({
    configPath: configResolution.path,
    configExplicit: configResolution.explicit,
    rootDir,
  });
  const result = await daemonClient.callTool({
    server: parsed.server,
    tool: parsed.tool,
    args: Object.keys(parsed.args).length > 0 ? parsed.args : undefined,
    timeoutMs: resolveServerCallTimeout(parsed.timeoutMs, undefined, parsed.server),
    disableOAuth: parsed.disableOAuth,
  });
  const { callResult } = wrapCallResult(result);
  printCallOutput(callResult, result, parsed.output);
  return true;
}

function resolveDaemonFastCallArgs(command: string, args: string[]): string[] | undefined {
  if (command === 'call') {
    return args;
  }
  return !command.includes('://') && /[.(]/.test(command) ? [command, ...args] : undefined;
}

function hasEphemeralServerFlag(args: readonly string[]): boolean {
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).some((token) => {
    const flag = token.split('=', 1)[0];
    return flag === '--http-url' || flag === '--sse' || flag === '--stdio';
  });
}

function resolveExplicitCallServer(args: readonly string[]): string | undefined {
  if (hasEphemeralServerFlag(args)) {
    return undefined;
  }
  let serverFlag: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token) {
      continue;
    }
    if (token === '--') break;
    if (token === '--server') {
      serverFlag = args[index + 1];
      index += 1;
      continue;
    }
    if (token.startsWith('--server=')) {
      serverFlag = token.slice('--server='.length);
      continue;
    }
    if (token.startsWith('-')) {
      continue;
    }
    if (token.includes('://')) {
      return undefined;
    }
    const separator = token.indexOf('.');
    if (separator > 0) {
      return token.slice(0, separator);
    }
    return serverFlag;
  }
  return serverFlag;
}

function isFastPathKeepAliveDisabled(server: string): boolean {
  const raw = process.env.MCPORTER_DISABLE_KEEPALIVE ?? process.env.MCPORTER_NO_KEEPALIVE;
  if (!raw) {
    return false;
  }
  const disabled = new Set(
    raw
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
  );
  return disabled.has('*') || disabled.has(server.toLowerCase());
}

function createDaemonOnlyRuntime(daemonClient: import('./daemon/client.js').DaemonClient): Runtime {
  return {
    listServers: () => [],
    getDefinitions: () => [],
    getDefinition: (server: string) => {
      throw new Error(`Server '${server}' is only available through the keep-alive daemon fast path.`);
    },
    registerDefinition: () => {
      throw new Error('Ad-hoc servers are not supported by the keep-alive daemon fast path.');
    },
    getInstructions: async () => undefined,
    listTools: async (server, options) =>
      (await daemonClient.listTools({
        server,
        includeSchema: options?.includeSchema,
        autoAuthorize: options?.autoAuthorize,
        allowCachedAuth: options?.allowCachedAuth,
        disableOAuth: options?.disableOAuth,
        timeoutMs: options?.timeoutMs,
      })) as Awaited<ReturnType<Runtime['listTools']>>,
    callTool: (server, toolName, options) =>
      daemonClient.callTool({
        server,
        tool: toolName,
        args: options?.args,
        timeoutMs: options?.timeoutMs,
        disableOAuth: options?.disableOAuth,
      }),
    listResources: (server, options) => {
      const params: Record<string, unknown> = { ...options };
      delete params.allowCachedAuth;
      delete params.disableOAuth;
      delete params.oauthSessionOptions;
      return daemonClient.listResources({
        server,
        params,
        allowCachedAuth: options?.allowCachedAuth,
        disableOAuth: options?.disableOAuth,
      });
    },
    readResource: (server, uri, options) =>
      daemonClient.readResource({
        server,
        uri,
        allowCachedAuth: options?.allowCachedAuth,
        disableOAuth: options?.disableOAuth,
      }),
    connect: async (server) => {
      throw new Error(`Server '${server}' is only available through daemon request methods.`);
    },
    close: async (server?: string) => {
      if (server) {
        await daemonClient.closeServer({ server }).catch(() => {});
      }
    },
  };
}
