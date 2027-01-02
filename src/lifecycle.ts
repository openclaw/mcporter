import type { CommandSpec, RawLifecycle, ServerDefinition, ServerLifecycle } from './config-schema.js';

export const DEFAULT_KEEP_ALIVE_IDLE_TIMEOUT_MS = 4 * 60 * 60 * 1000;

export function keepAliveLifecycle(idleTimeoutMs = DEFAULT_KEEP_ALIVE_IDLE_TIMEOUT_MS) {
  return { mode: 'keep-alive' as const, idleTimeoutMs };
}

const DEFAULT_KEEP_ALIVE = new Set(['chrome-devtools', 'mobile-mcp', 'playwright', 'cloudbase']);

const includeOverride = parseList(process.env.MCPORTER_KEEPALIVE);
const excludeOverride = parseList(process.env.MCPORTER_DISABLE_KEEPALIVE ?? process.env.MCPORTER_NO_KEEPALIVE);

interface CommandSignature {
  readonly label: string;
  readonly fragments: string[];
}

const KEEP_ALIVE_COMMANDS: CommandSignature[] = [
  { label: 'chrome-devtools', fragments: ['chrome-devtools-mcp'] },
  { label: 'mobile-mcp', fragments: ['@mobilenext/mobile-mcp', 'mobile-mcp'] },
  { label: 'playwright', fragments: ['@playwright/mcp', 'playwright/mcp'] },
  { label: 'cloudbase', fragments: ['@cloudbase/cloudbase-mcp', 'cloudbase-mcp'] },
];

const CHROME_DEVTOOLS_URL_PLACEHOLDER_PATTERN = /\$\{CHROME_DEVTOOLS_URL(?::-[^}]*)?\}|\$env:CHROME_DEVTOOLS_URL\b/;

export function resolveLifecycle(
  name: string,
  rawLifecycle: RawLifecycle | undefined,
  command: CommandSpec,
  options?: { dynamicChromePort?: boolean }
): ServerLifecycle | undefined {
  const canonicalName = canonicalKeepAliveName(command);
  const matches = (names: Set<string>) =>
    names.has('*') || names.has(name.toLowerCase()) || (canonicalName !== undefined && names.has(canonicalName));

  const lifecycle = rawLifecycle ? coerceLifecycle(rawLifecycle) : undefined;
  if (matches(includeOverride)) {
    return lifecycle?.mode === 'keep-alive' ? lifecycle : keepAliveLifecycle();
  }
  if (matches(excludeOverride)) {
    return undefined;
  }

  if (lifecycle) {
    return lifecycle;
  }
  if (command.kind === 'stdio' && (options?.dynamicChromePort || commandRequiresDynamicChromePort(command))) {
    // Each Chrome DevTools MCP instance is tied to a specific Chrome port. Opt out of keep-alive so
    // the runtime (and daemon) relaunches the bridge whenever CHROME_DEVTOOLS_URL changes.
    return { mode: 'ephemeral' };
  }
  if (matches(DEFAULT_KEEP_ALIVE)) {
    return keepAliveLifecycle();
  }
  return undefined;
}

export function canonicalKeepAliveName(command: CommandSpec): string | undefined {
  if (command.kind !== 'stdio') {
    return undefined;
  }
  const tokens = [command.command, ...command.args].map((token) => token.toLowerCase());
  const match = KEEP_ALIVE_COMMANDS.find((signature) =>
    signature.fragments.some((fragment) => tokens.some((token) => token.includes(fragment)))
  );
  return match?.label;
}

export function hasDynamicChromePortPlaceholder(tokens: readonly string[]): boolean {
  return tokens.some((token) => CHROME_DEVTOOLS_URL_PLACEHOLDER_PATTERN.test(token));
}

function commandRequiresDynamicChromePort(command: CommandSpec): boolean {
  if (command.kind !== 'stdio') {
    return false;
  }
  return hasDynamicChromePortPlaceholder([command.command, ...command.args]);
}

function parseList(value: string | undefined): Set<string> {
  return new Set(
    value
      ?.split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean)
  );
}

function coerceLifecycle(raw: RawLifecycle): ServerLifecycle | undefined {
  const mode = typeof raw === 'string' ? raw : raw.mode;
  if (mode === 'ephemeral') return { mode };
  if (mode !== 'keep-alive') return undefined;
  const idle = typeof raw === 'object' && raw.mode === 'keep-alive' ? raw.idleTimeoutMs : undefined;
  return keepAliveLifecycle(
    typeof idle === 'number' && Number.isFinite(idle) && (idle === 0 || idle >= 1) ? Math.trunc(idle) : undefined
  );
}

export function isKeepAliveServer(definition: ServerDefinition | undefined): boolean {
  return definition?.lifecycle?.mode === 'keep-alive';
}
