import { spawn } from 'node:child_process';
import type { ServerDefinition, StdioCommand } from '../config-schema.js';
import type { OAuthAuthorizationRequest } from '../oauth.js';
import { childEnvWithoutVaultSecrets } from '../oauth-vault-encryption.js';
import { suppressBrowserLaunchFromEnv } from '../oauth-browser-suppression.js';
import { analyzeConnectionError } from '../error-classifier.js';
import { clearOAuthCaches } from '../oauth-persistence.js';
import type { Runtime } from '../runtime.js';
import { isOAuthFlowError, resolveOAuthTimeoutFromEnv } from '../runtime/oauth.js';
import { renderAdhocServerHelpLines } from './adhoc-help.js';
import { extractEphemeralServerFlags } from './ephemeral-flags.js';
import { CliUsageError } from './errors.js';
import { persistPreparedEphemeralServer, prepareEphemeralServerTarget } from './ephemeral-target.js';
import { looksLikeHttpUrl } from './http-utils.js';
import {
  chooseClosestIdentifier,
  normalizeIdentifier,
  renderIdentifierResolutionMessages,
} from './identifier-helpers.js';
import { buildConnectionIssueEnvelope } from './json-output.js';
import { getActiveLogger, logInfo, logWarn } from './logger-context.js';
import { consumeTextOrJson } from './output-format.js';
import { dimText, yellowText } from './terminal.js';

export interface AuthCommandOptions {
  readonly oauthTimeoutMs?: number;
}

export async function handleAuth(runtime: Runtime, args: string[], options: AuthCommandOptions = {}): Promise<void> {
  const noBrowser = consumeBrowserSuppression(args);
  const oauthTimeoutMs = options.oauthTimeoutMs ?? resolveOAuthTimeoutFromEnv();
  const resetIndex = args.indexOf('--reset');
  const shouldReset = resetIndex !== -1;
  if (shouldReset) {
    args.splice(resetIndex, 1);
  }
  const ephemeralSpec = extractEphemeralServerFlags(args);
  const format = consumeTextOrJson(args);
  const input = args.shift();
  const prepared = await prepareEphemeralServerTarget({
    runtime,
    target: input,
    ephemeral: ephemeralSpec,
    nameHints: ephemeralSpec && input && !looksLikeHttpUrl(input) ? [input] : [],
    reuseFromSpec: true,
  });
  if (!prepared.target) {
    throw new CliUsageError('Usage: mcporter auth <server | url> [--http-url <url> | --stdio <command>]');
  }
  const { definition, name: target } = resolveAuthDefinition(runtime, prepared.target);
  if (shouldReset) {
    await clearOAuthCaches(definition);
    if (!noBrowser) {
      logInfo(`Cleared cached credentials for '${target}'.`);
    }
  }

  if (definition.command.kind === 'stdio' && definition.oauthCommand) {
    logInfo(`Starting auth helper for '${target}' (stdio). Leave this running until the browser flow completes.`);
    try {
      await runStdioAuth(definition.command, definition.oauthCommand.args, noBrowser);
      logInfo(`Auth helper for '${target}' finished. You can now call tools.`);
    } finally {
      await persistPreparedEphemeralServer(runtime, prepared);
    }
    return;
  }

  let authorizationOutputEmitted = false;
  const onAuthorizationUrl = ({ authorizationUrl, redirectUrl }: OAuthAuthorizationRequest) => {
    authorizationOutputEmitted = true;
    console.log(format === 'json' ? JSON.stringify({ authorizationUrl, redirectUrl }, null, 2) : authorizationUrl);
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (!noBrowser) {
        logInfo(`Initiating OAuth flow for '${target}'...`);
      }
      const tools = await withInfoLogsSuppressed(noBrowser, () =>
        runtime.listTools(target, {
          autoAuthorize: true,
          timeoutMs: oauthTimeoutMs,
          ...(noBrowser ? { oauthSessionOptions: { suppressBrowserLaunch: true, onAuthorizationUrl } } : {}),
        })
      );
      await persistPreparedEphemeralServer(runtime, prepared);
      if (!noBrowser) {
        logInfo(`Authorization complete. ${tools.length} tool${tools.length === 1 ? '' : 's'} available.`);
      }
      return;
    } catch (error) {
      await persistPreparedEphemeralServer(runtime, prepared);
      if (attempt === 0 && shouldRetryAuthError(error)) {
        logWarn('Server signaled OAuth after the initial attempt. Retrying with browser flow...');
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (format === 'json') {
        if (authorizationOutputEmitted) {
          console.error(`Failed to authorize '${target}': ${message}`);
        } else {
          const payload = buildConnectionIssueEnvelope({
            server: target,
            error,
            issue: analyzeConnectionError(error),
          });
          console.log(JSON.stringify(payload, null, 2));
        }
        process.exitCode = 1;
        return;
      }
      throw new Error(`Failed to authorize '${target}': ${message}`, { cause: error });
    }
  }
}

async function withInfoLogsSuppressed<T>(enabled: boolean, task: () => Promise<T>): Promise<T> {
  if (!enabled) {
    return task();
  }
  const logger = getActiveLogger();
  const originalInfo = logger.info.bind(logger);
  logger.info = () => {};
  try {
    return await task();
  } finally {
    logger.info = originalInfo;
  }
}

async function runStdioAuth(command: StdioCommand, args: string[], noBrowser: boolean): Promise<void> {
  const env = childEnvWithoutVaultSecrets(noBrowser ? { ...process.env, MCPORTER_OAUTH_NO_BROWSER: '1' } : process.env);
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, [...command.args, ...args], {
      stdio: 'inherit',
      cwd: command.cwd,
      env,
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Auth helper exited with code ${code ?? 'null'}`));
      }
    });
  });
}

// Same server-name heuristic as `mcporter list`; messages go to stderr so `--json` stdout stays parseable.
function resolveAuthDefinition(runtime: Runtime, name: string): { definition: ServerDefinition; name: string } {
  try {
    return { definition: runtime.getDefinition(name), name };
  } catch (error) {
    if (!(error instanceof Error) || !/Unknown MCP server/i.test(error.message)) {
      throw error;
    }
    const resolution = chooseClosestIdentifier(
      name,
      runtime.getDefinitions().map((entry) => entry.name)
    );
    if (resolution) {
      // Names without ASCII letters or digits normalize to '' and would all match each other;
      // auth may reset credentials, so those only get a hint.
      const autoCorrect =
        resolution.kind === 'auto' && normalizeIdentifier(name) !== '' && normalizeIdentifier(resolution.value) !== '';
      const messages = renderIdentifierResolutionMessages({
        entity: 'server',
        attempted: name,
        resolution: autoCorrect ? resolution : { kind: 'suggest', value: resolution.value },
      });
      if (autoCorrect && messages.auto) {
        console.error(dimText(messages.auto));
        return { definition: runtime.getDefinition(resolution.value), name: resolution.value };
      }
      if (messages.suggest) {
        console.error(yellowText(messages.suggest));
      }
    }
    throw new CliUsageError(error.message);
  }
}

function consumeBrowserSuppression(args: string[]): boolean {
  const fromEnv = suppressBrowserLaunchFromEnv(process.env);
  const noBrowserIndex = args.indexOf('--no-browser');
  if (noBrowserIndex !== -1) {
    args.splice(noBrowserIndex, 1);
  }
  const browserIndex = args.indexOf('--browser');
  if (browserIndex !== -1) {
    const value = args[browserIndex + 1];
    if (!value) {
      throw new CliUsageError("Flag '--browser' requires a value.");
    }
    if (value !== 'none') {
      throw new CliUsageError("--browser must be 'none' when provided to mcporter auth.");
    }
    args.splice(browserIndex, 2);
  }
  return fromEnv || noBrowserIndex !== -1 || browserIndex !== -1;
}

function shouldRetryAuthError(error: unknown): boolean {
  if (isOAuthFlowError(error)) {
    return false;
  }
  return analyzeConnectionError(error).kind === 'auth';
}

export function printAuthHelp(): void {
  const lines = [
    'Usage: mcporter auth <server | url> [flags]',
    '',
    'Purpose:',
    '  Run the authentication flow for a server without listing tools.',
    '',
    'Common flags:',
    '  --reset                 Clear cached credentials before re-authorizing.',
    '  --json                  Emit a JSON envelope on failure (and auth-start JSON with --no-browser).',
    '  --no-browser            Print the OAuth authorization URL without launching a browser.',
    '  --browser none          Alias for --no-browser (also supported by config login).',
    '  MCPORTER_OAUTH_NO_BROWSER=1|true|yes also enables --no-browser behavior.',
    '',
    'Ad-hoc targets:',
    ...renderAdhocServerHelpLines(24),
    '',
    'Examples:',
    '  mcporter auth linear',
    '  mcporter auth linear --no-browser',
    '  mcporter auth https://mcp.example.com/mcp',
    '  mcporter auth --stdio "npx -y chrome-devtools-mcp@latest"',
    '  mcporter auth --http-url http://localhost:3000/mcp --allow-http',
  ];
  console.error(lines.join('\n'));
}
