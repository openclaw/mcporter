import { z } from 'zod';

export const OAuthRequestedScopeSchema = z
  .string()
  .regex(
    /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/,
    'OAuth requested scope must be a non-empty, space-separated list of OAuth scope tokens.'
  );

const ImportKindSchema = z
  .enum(['cursor', 'claude-code', 'claude-desktop', 'codex', 'windsurf', 'opencode', 'vscode'])
  .describe('Supported editor/client configurations to import MCP servers from');

export type ImportKind = z.infer<typeof ImportKindSchema>;

export const DEFAULT_IMPORTS: ImportKind[] = [
  'cursor',
  'claude-code',
  'claude-desktop',
  'codex',
  'windsurf',
  'opencode',
  'vscode',
];

const RawLifecycleSchema = z
  .union([
    z.literal('keep-alive').describe('Keep the server connection alive'),
    z.literal('ephemeral').describe('Connect only when needed'),
    z.object({
      mode: z.union([z.literal('keep-alive'), z.literal('ephemeral')]).describe('Connection lifecycle mode'),
      idleTimeoutMs: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
          'Keep-alive idle timeout in milliseconds. Defaults to 14400000 (4 hours). Set 0 to disable idle retirement.'
        ),
    }),
  ])
  .describe('Server connection lifecycle: keep-alive maintains persistent connections, ephemeral connects on-demand');

export type RawLifecycle = z.infer<typeof RawLifecycleSchema>;

const ToolNamesSchema = z.array(z.string()).describe('Exact MCP tool names');

const RawLoggingSchema = z
  .object({
    daemon: z
      .object({
        enabled: z.boolean().optional().describe('Enable daemon logging for this server'),
      })
      .optional()
      .describe('Daemon-specific logging configuration'),
  })
  .optional()
  .describe('Logging configuration for the server');

const RawHttpFetchSchema = z
  .enum(['default', 'node-http1'])
  .describe('HTTP fetch implementation for Streamable HTTP/SSE requests');

const ProtocolVersionSchema = z
  .enum(['auto', 'legacy', '2026-07-28'])
  .describe('MCP protocol negotiation mode; defaults to auto');

export type ProtocolVersion = z.infer<typeof ProtocolVersionSchema>;

const ChromeDevtoolsRelayPolicySchema = z
  .enum(['off', 'prefer', 'require'])
  .describe('OpenClaw Chrome extension relay routing policy; defaults to prefer');

export type ChromeDevtoolsRelayPolicy = z.infer<typeof ChromeDevtoolsRelayPolicySchema>;

const RawRefreshSchema = z
  .object({
    tokenEndpoint: z.string().optional().describe('OAuth token endpoint used to refresh access tokens'),
    token_endpoint: z.string().optional().describe('OAuth token endpoint used to refresh access tokens'),
    clientIdEnv: z.string().optional().describe('Environment variable containing the OAuth client id'),
    client_id_env: z.string().optional().describe('Environment variable containing the OAuth client id'),
    clientSecretEnv: z.string().optional().describe('Environment variable containing the OAuth client secret'),
    client_secret_env: z.string().optional().describe('Environment variable containing the OAuth client secret'),
    clientAuthMethod: z.string().optional().describe('OAuth token endpoint client auth method'),
    client_auth_method: z.string().optional().describe('OAuth token endpoint client auth method'),
    refreshSkewSeconds: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Refresh before expiry by this many seconds'),
    refresh_skew_seconds: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Refresh before expiry by this many seconds'),
    accessTokenEnv: z.string().optional().describe('STDIO env var that receives the refreshed access token'),
    access_token_env: z.string().optional().describe('STDIO env var that receives the refreshed access token'),
  })
  .describe('Refreshable bearer token settings');

export function stringEntries(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).filter((entry) => typeof entry[1] === 'string'));
}

// Older versions ignored these fields, so a malformed saved value must not stop the config from loading.
const NativeHeaderMapSchema = z.preprocess(stringEntries, z.record(z.string(), z.string()).optional()).optional();

const HttpHeadersSchema = NativeHeaderMapSchema.describe(
  'HTTP/SSE request headers sent as written, without placeholder expansion.'
);

const EnvHttpHeadersSchema = NativeHeaderMapSchema.describe(
  'HTTP/SSE request header names mapped to environment variable names. An unset or blank variable falls back to httpHeaders, or omits the header.'
);

const BearerTokenEnvSchema = z
  .string()
  .optional()
  .describe(
    'Name of a required, nonblank token environment variable for HTTP/SSE. Adds Bearer unless already present (case-insensitive).'
  );

export const RawEntrySchema = z
  .object({
    description: z.string().optional().describe('Human-readable description of the server'),
    baseUrl: z.string().optional().describe('Base URL for HTTP/SSE transport (camelCase)'),
    base_url: z.string().optional().describe('Base URL for HTTP/SSE transport (snake_case)'),
    url: z.string().optional().describe('Server URL for HTTP/SSE transport'),
    serverUrl: z.string().optional().describe('Server URL for HTTP/SSE transport (camelCase)'),
    server_url: z.string().optional().describe('Server URL for HTTP/SSE transport (snake_case)'),
    command: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe('Command to spawn for stdio transport (string or array of arguments)'),
    executable: z.string().optional().describe('Executable path for stdio transport'),
    args: z.array(z.string()).optional().describe('Arguments to pass to the stdio command'),
    cwd: z
      .string()
      .optional()
      .describe(
        'Working directory for stdio servers. A leading ~ is expanded to $HOME; relative paths resolve against the config file directory'
      ),
    headers: z
      .record(z.string(), z.string())
      .optional()
      .describe('HTTP headers for requests. Supports ${VAR}, ${VAR:-fallback}, and whole-value $env:VAR placeholders'),
    env: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Environment variables for stdio commands. Supports ${VAR}, ${VAR:-fallback}, and whole-value $env:VAR placeholders'
      ),
    auth: z.string().optional().describe('Authentication method (e.g., "oauth")'),
    tokenCacheDir: z.string().optional().describe('Directory for caching OAuth tokens (camelCase)'),
    token_cache_dir: z.string().optional().describe('Directory for caching OAuth tokens (snake_case)'),
    clientName: z.string().optional().describe('Client identifier for server telemetry (camelCase)'),
    client_name: z.string().optional().describe('Client identifier for server telemetry (snake_case)'),
    protocolVersion: ProtocolVersionSchema.optional().describe('MCP protocol negotiation mode (camelCase)'),
    protocol_version: ProtocolVersionSchema.optional().describe('MCP protocol negotiation mode (snake_case)'),
    chromeDevtoolsRelay: ChromeDevtoolsRelayPolicySchema.optional().describe(
      'OpenClaw Chrome extension relay policy for chrome-devtools-mcp (camelCase)'
    ),
    chrome_devtools_relay: ChromeDevtoolsRelayPolicySchema.optional().describe(
      'OpenClaw Chrome extension relay policy for chrome-devtools-mcp (snake_case)'
    ),
    oauthClientId: z.string().optional().describe('Pre-registered OAuth client id (camelCase)'),
    oauth_client_id: z.string().optional().describe('Pre-registered OAuth client id (snake_case)'),
    oauthClientSecret: z.string().optional().describe('Pre-registered OAuth client secret (camelCase)'),
    oauth_client_secret: z.string().optional().describe('Pre-registered OAuth client secret (snake_case)'),
    oauthClientSecretEnv: z.string().optional().describe('Environment variable containing the OAuth client secret'),
    oauth_client_secret_env: z.string().optional().describe('Environment variable containing the OAuth client secret'),
    oauthTokenEndpointAuthMethod: z
      .string()
      .optional()
      .describe('OAuth token endpoint auth method, e.g. client_secret_post'),
    oauth_token_endpoint_auth_method: z
      .string()
      .optional()
      .describe('OAuth token endpoint auth method, e.g. client_secret_post'),
    oauthRedirectUrl: z.string().optional().describe('Custom OAuth redirect URL (camelCase)'),
    oauth_redirect_url: z.string().optional().describe('Custom OAuth redirect URL (snake_case)'),
    oauthCallbackListen: z
      .string()
      .optional()
      .describe('host:port the OAuth callback server listens on when it differs from the redirect URL (camelCase)'),
    oauth_callback_listen: z
      .string()
      .optional()
      .describe('host:port the OAuth callback server listens on when it differs from the redirect URL (snake_case)'),
    oauthClientMetadataUrl: z.string().optional().describe('OAuth Client ID Metadata Document URL (camelCase)'),
    oauth_client_metadata_url: z.string().optional().describe('OAuth Client ID Metadata Document URL (snake_case)'),
    oauthScope: z.string().optional().describe('OAuth scope override (camelCase)'),
    oauth_scope: z.string().optional().describe('OAuth scope override (snake_case)'),
    oauthRequestedScope: OAuthRequestedScopeSchema.optional().describe(
      'Exact scope string for OAuth authorization requests (camelCase)'
    ),
    oauth_requested_scope: OAuthRequestedScopeSchema.optional().describe(
      'Exact scope string for OAuth authorization requests (snake_case)'
    ),
    oauthCommand: z
      .object({
        args: z.array(z.string()).describe('Arguments for the OAuth command'),
      })
      .optional()
      .describe('Custom OAuth command configuration for stdio servers (camelCase)'),
    oauth_command: z
      .object({
        args: z.array(z.string()).describe('Arguments for the OAuth command'),
      })
      .optional()
      .describe('Custom OAuth command configuration for stdio servers (snake_case)'),
    bearerToken: z.string().optional().describe('Static bearer token for authentication (camelCase)'),
    bearer_token: z.string().optional().describe('Static bearer token for authentication (snake_case)'),
    bearerTokenEnv: BearerTokenEnvSchema,
    bearer_token_env: BearerTokenEnvSchema,
    httpHeaders: HttpHeadersSchema,
    envHttpHeaders: EnvHttpHeadersSchema,
    refresh: RawRefreshSchema.optional(),
    httpFetch: RawHttpFetchSchema.optional().describe('HTTP fetch implementation for Streamable HTTP/SSE requests'),
    http_fetch: RawHttpFetchSchema.optional().describe('HTTP fetch implementation for Streamable HTTP/SSE requests'),
    lifecycle: RawLifecycleSchema.optional(),
    logging: RawLoggingSchema,
    allowedTools: ToolNamesSchema.optional().describe('Only these exact tool names are exposed (camelCase)'),
    allowed_tools: ToolNamesSchema.optional().describe('Only these exact tool names are exposed (snake_case)'),
    blockedTools: ToolNamesSchema.optional().describe('These exact tool names are hidden and blocked (camelCase)'),
    blocked_tools: ToolNamesSchema.optional().describe('These exact tool names are hidden and blocked (snake_case)'),
  })
  .superRefine((entry, ctx) => {
    const hasAllowed = entry.allowedTools !== undefined || entry.allowed_tools !== undefined;
    const hasBlocked = entry.blockedTools !== undefined || entry.blocked_tools !== undefined;
    if (hasAllowed && hasBlocked) {
      ctx.addIssue({
        code: 'custom',
        message: 'Specify either allowedTools or blockedTools, not both.',
        path: ['allowedTools'],
      });
    }
  })
  .describe('MCP server definition supporting both HTTP/SSE and stdio transports');

export const VaultEncryptionPolicySchema = z.enum(['optional', 'required']);
export type VaultEncryptionPolicy = z.infer<typeof VaultEncryptionPolicySchema>;

export const RawConfigSchema = z
  .object({
    mcpServers: z.record(z.string(), RawEntrySchema).describe('Map of server names to their configurations'),
    daemonIdleTimeoutMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Idle timeout in milliseconds before shutting down an inactive daemon'),
    daemon_idle_timeout_ms: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Idle timeout in milliseconds before shutting down an inactive daemon'),
    oauthVaultEncryption: VaultEncryptionPolicySchema.optional().describe(
      'Policy for the shared OAuth vault: "required" refuses every vault operation unless MCPORTER_VAULT_PASSWORD is set. MCPORTER_VAULT_ENCRYPTION overrides this key.'
    ),
    imports: z
      .array(ImportKindSchema)
      .optional()
      .describe('Editor configurations to import servers from. Omit to use defaults, or set to [] to disable imports'),
  })
  .describe('mcporter configuration file schema');

export type RawEntry = z.infer<typeof RawEntrySchema>;
export type RawConfig = z.infer<typeof RawConfigSchema>;
export type RawRefresh = z.infer<typeof RawRefreshSchema>;

export interface HttpCommand {
  readonly kind: 'http';
  readonly url: URL;
  readonly headers?: Record<string, string>;
}

export interface StdioCommand {
  readonly kind: 'stdio';
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
}

export type CommandSpec = HttpCommand | StdioCommand;

export interface ServerSource {
  readonly kind: 'local' | 'import';
  readonly path: string;
  readonly importKind?: ImportKind;
}

export type ServerLifecycle =
  | {
      mode: 'keep-alive';
      idleTimeoutMs?: number;
    }
  | {
      mode: 'ephemeral';
    };

export interface ServerLoggingOptions {
  readonly daemon?: {
    readonly enabled?: boolean;
  };
}

export interface RefreshableBearerOptions {
  readonly tokenEndpoint: string;
  readonly clientIdEnv?: string;
  readonly clientSecretEnv?: string;
  readonly clientAuthMethod?: string;
  readonly refreshSkewSeconds?: number;
  readonly accessTokenEnv?: string;
}

export interface ServerDefinition {
  readonly name: string;
  readonly description?: string;
  readonly command: CommandSpec;
  readonly env?: Record<string, string>;
  readonly bearerTokenEnv?: string;
  /** Sent as written; `headers` values are templates. */
  readonly httpHeaders?: Record<string, string>;
  /** Header name to environment variable name. */
  readonly envHttpHeaders?: Record<string, string>;
  readonly auth?: string;
  readonly tokenCacheDir?: string;
  /** Vault encryption policy from the top-level config key; the env var overrides it. */
  readonly oauthVaultEncryption?: VaultEncryptionPolicy;
  readonly clientName?: string;
  readonly protocolVersion?: ProtocolVersion;
  readonly chromeDevtoolsRelay?: ChromeDevtoolsRelayPolicy;
  readonly oauthClientId?: string;
  readonly oauthClientSecret?: string;
  readonly oauthClientSecretEnv?: string;
  readonly oauthTokenEndpointAuthMethod?: string;
  readonly oauthRedirectUrl?: string;
  readonly oauthCallbackListen?: string;
  readonly oauthClientMetadataUrl?: string;
  readonly oauthScope?: string;
  readonly oauthRequestedScope?: string;
  readonly oauthCommand?: {
    readonly args: string[];
  };
  readonly refresh?: RefreshableBearerOptions;
  readonly httpFetch?: 'default' | 'node-http1';
  readonly source?: ServerSource;
  readonly sources?: readonly ServerSource[];
  readonly lifecycle?: ServerLifecycle;
  readonly logging?: ServerLoggingOptions;
  /** When specified, only these exact tool names are exposed. Empty array blocks all tools. */
  readonly allowedTools?: readonly string[];
  /** When specified, these exact tool names are hidden and blocked. Cannot be combined with allowedTools. */
  readonly blockedTools?: readonly string[];
}

export interface LoadConfigOptions {
  readonly configPath?: string;
  readonly rootDir?: string;
}
