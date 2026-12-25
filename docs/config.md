---
summary: 'How mcporter discovers, merges, and mutates configuration files (project + home + imports), including OAuth and persistence.'
read_when:
  - 'Working on config resolution, imports, or mcporter config subcommands'
---

# Configuration Guide

## Quick Start

1. Create `config/mcporter.json` at the repo root:
   ```jsonc
   {
     "$schema": "https://raw.githubusercontent.com/openclaw/mcporter/main/mcporter.schema.json",
     "mcpServers": {
       "linear": {
         "description": "Linear issues",
         "baseUrl": "https://mcp.linear.app/mcp",
         "bearerTokenEnv": "LINEAR_API_KEY",
       },
     },
     "imports": ["cursor", "claude-code", "claude-desktop", "codex", "windsurf", "opencode", "vscode"],
   }
   ```
   The `$schema` property enables IDE autocomplete and validation. Use the raw GitHub URL for the latest schema, or copy `mcporter.schema.json` locally.
2. Run `mcporter config get linear` to inspect the definition. Run `mcporter list linear` to check connectivity.
3. Use `mcporter config add shadcn https://www.shadcn.io/api/mcp` to persist another server without editing JSON.
4. Authenticate any OAuth-backed server with either `mcporter auth <name>` or `mcporter config login <name>`; tokens land in the shared vault (`~/.mcporter/credentials.json`, or `$XDG_DATA_HOME/mcporter/credentials.json` when set) unless you override `tokenCacheDir`.

JSON and JSONC config files, including editor imports, accept a leading UTF-8 BOM (for example, files written by Windows PowerShell 5.1). Stdio command strings preserve empty quoted arguments such as `node server.mjs --label ""`; argv arrays remain the clearest way to express exact arguments.

## Config Resolution Order

`mcporter list` connects to the selected servers and can start stdio commands
from project files and editor imports. In a new workspace, use
`mcporter config list` and `mcporter config list --source import` to inspect
the entries without starting servers. To use only a chosen file's own entries,
pass `--config <file>` and set `"imports": []` in that file.

An explicit path selects a single MCPorter config layer. That layer can still import editor servers. A blank `--config`, `configPath` or `MCPORTER_CONFIG` stops resolution. Omit the override to use normal discovery.

1. `--config <file>` or the programmatic `configPath` takes precedence. Quoted home-relative paths such as `--config '~/.mcporter/mcporter.json'` expand consistently for reads and writes.
2. Otherwise, `MCPORTER_CONFIG` can select a file. With either explicit setting, a read failure, invalid JSON or an entry that does not match the config schema names the path and the reason in one line. A config file passed directly to `generate-cli` also reports JSON and schema errors with its path. For programmatic callers, the original parser or schema error is available as `error.cause`. A discovered layer with invalid JSON is skipped with a warning; one that does not match the schema stops with the same one-line error. `mcporter config add` can still create a missing file.
3. Otherwise, mcporter loads both of these layers (when present):
   - `$XDG_CONFIG_HOME/mcporter/mcporter.json[c]` when `XDG_CONFIG_HOME` is set, falling back to `~/.mcporter/mcporter.json[c]` when no XDG mcporter config exists
   - `<root>/config/mcporter.json`
     Entries from the project file override entries with the same name from the home file. Each layer still pulls in its own imports before merging.

MCPorter uses absolute XDG paths when set. Empty or relative values fall back to `~/.mcporter`.

| Kind                       | XDG path                                        | Default                            |
| -------------------------- | ----------------------------------------------- | ---------------------------------- |
| Config                     | `$XDG_CONFIG_HOME/mcporter/mcporter.json[c]`    | `~/.mcporter/mcporter.json[c]`     |
| [Vault](#vault-encryption) | `$XDG_DATA_HOME/mcporter/credentials.json`      | `~/.mcporter/credentials.json`     |
| Schema cache               | `$XDG_CACHE_HOME/mcporter/<server>/schema.json` | `~/.mcporter/<server>/schema.json` |

`tokenCacheDir` selects a per-server directory for OAuth and schema files. The shared daemon uses the OS account home independently of `HOME` and XDG settings. Migration also checks the old `$XDG_STATE_HOME/mcporter/daemon` location. See [daemon isolation and migration](daemon.md) for `MCPORTER_DAEMON_DIR`.

## Discovery & Precedence

Imports fill missing names. The first valid import wins across layers, so changing the project import order cannot replace a server already loaded from the home layer. To override it, define that name in the project's `mcpServers`. Ad-hoc targets take precedence for the current command.

Omit `imports` to use Cursor, Claude Code, Claude Desktop, Codex, Windsurf, OpenCode and VS Code in that order. A nonempty list gives the named sources priority, then checks the remaining defaults. Use `"imports": []` to disable imports for that layer.

`mcporter config get <name>` shows the origin of a definition. Imports are read-only. To edit one locally, copy it with `mcporter config import <kind> --copy` or `mcporter config add linear --copy-from claude-code:linear`.

## CLI Workflows

`config add` writes to one file. The first matching choice wins.

1. `--persist <path>` selects a custom file.
2. `--scope home` selects the XDG or default home JSON file. `--scope project` selects `<root>/config/mcporter.json`.
3. `--config` or `MCPORTER_CONFIG` selects the explicit file.
4. Otherwise the target is `<root>/config/mcporter.json`, even if a home file exists.

`--scope home` always writes `mcporter.json`. Creating that file can hide the `mcporter.jsonc` you currently use, or the fallback registry in `~/.mcporter` when XDG is set. Check the active paths with `mcporter config doctor`. To update an existing file, pass its path without `--scope`, for example `mcporter --config ~/.mcporter/mcporter.jsonc config add demo --stdio node --arg server.mjs`.

`config add`, `config remove`, and `config import --copy` preserve supported unrelated top-level settings, including `daemonIdleTimeoutMs` and `daemon_idle_timeout_ms` as written, along with the `imports` list and unaffected server entries. Adding an existing server name or copying an import with a colliding name replaces the whole server entry rather than patching individual fields; omitted fields from the old entry are not retained.

### `mcporter config list [filter]`

- Shows **local** entries by default. Pass `--source import` to list imported editor configs, or `--json` for machine output.
- Always appends a summary of other config files (paths, counts, sample names) so you know where imported entries live.
- `filter` accepts a name substring, a glob fragment (`*` matches any sequence; `?` matches one character), or a `source:cursor` selector used with `--source import`. Other characters, including dots, match literally.
- Adds informational notes when we auto-correct names (same machinery as `mcporter list`).

### `mcporter config get <name>`

- Prints the resolved definition for a single server, including the on-disk path, inherited headers/env, and transport details.
- Near-miss names are auto-corrected with the same heuristics as `mcporter list`/`call`, and you’ll see suggestions whenever ambiguity remains.
- Supports ad-hoc descriptors so you can inspect a URL before persisting it.

### `mcporter config add <name> [target]`

- Persists a server into the writable config file. Accepts both positional shortcuts (`mcporter config add sentry https://mcp.sentry.dev/mcp`) and flag-driven definitions:
  - `--transport http|sse|stdio`
  - `--url` or `--command`/`--stdio`
  - `--env`, `--header`, `--token-cache-dir`, `--description`, `--client-name`, `--oauth-redirect-url`
  - `--bearer-token-env NAME` to read an HTTP/SSE bearer token from the environment when connecting.
  - `--oauth-client-id`, `--oauth-client-secret-env`, `--oauth-token-endpoint-auth-method` for pre-registered OAuth clients.
  - `--oauth-callback-listen host:port` when the redirect URL is forwarded to a different local address.
  - `--oauth-requested-scope "scope1 scope2"` to choose the exact scopes requested during OAuth authorization.
  - `--copy-from importKind:name` to clone settings from an imported entry before editing.
- `--dry-run` shows the JSON diff without writing, while `--persist <path>` overrides the destination file.

### `mcporter config remove <name>`

- Removes the local definition. Names sourced exclusively from imports remain untouched until you copy them locally.

### `mcporter config import <kind>`

- Displays (and optionally copies) entries from editor-specific configs:
  - `cursor`: `.cursor/mcp.json` in the repo, falling back to `~/.config/Cursor/User/mcp.json` (or `%APPDATA%/Cursor/User` on Windows).
  - `claude-code`: `<root>/.claude/settings.local.json`, `<root>/.claude/settings.json`, `<root>/.claude/mcp.json`, then `~/.claude/settings.json`, `~/.claude/mcp.json`, `~/.claude.json`. `settings.local.json` is meant for untracked per-developer overrides, while `settings.json` is the shared project config.
  - `claude-desktop`: platform-specific `Claude/claude_desktop_config.json` paths.
  - `codex`: `<root>/.codex/config.toml`, then `~/.codex/config.toml`.
  - `windsurf`: Codeium’s Windsurf config under `%APPDATA%/Codeium/windsurf/mcp_config.json` or `~/.codeium/windsurf/mcp_config.json`.
  - `opencode`: Honors `OPENCODE_CONFIG` when set, then `<root>/opencode.json(c)`, `OPENCODE_CONFIG_DIR/opencode.json(c)`, and finally `${XDG_CONFIG_HOME:-~/.config}/opencode/opencode.json(c)` (or `%APPDATA%/opencode/opencode.json(c)` on Windows). Both `.json` and `.jsonc` extensions are supported.
  - `vscode`: `Code/User/mcp.json` (stable + Insiders) inside the OS-appropriate config directory.
- `--copy` writes selected entries into your local config; `--filter <substring>` narrows the import list; `--path <file>` lets you point at bespoke locations. Both valued flags reject missing or empty values before reading or copying entries.

### `mcporter config login <name|url>` / `logout`

- Mirrors `mcporter auth`. `login` completes OAuth (or token provisioning) for either a named server or an ad-hoc URL. When a hosted MCP returns 401/403, mcporter automatically promotes that target to OAuth and re-runs the flow, matching the behavior documented in `docs/adhoc.md`.
- Once an OAuth provider supplies a token, that token takes precedence over a configured `Authorization` header on HTTP and SSE requests. A later 401 refreshes against the OAuth token actually sent; the configured header remains available when the provider has no token.
- Silent refresh reuses the protected-resource metadata URL learned during authorization, including URLs advertised only through `WWW-Authenticate`. Saved discovery and credential issuers must agree before refresh; divergent saved state is retained for diagnosis and requires reauthorization.
- Cached OAuth tokens issued without an expiry are reused until the server rejects them. Tokens with only a relative `expires_in` and no stored expiry are re-checked because their age is unknown.
- `--no-browser` suppresses automatic browser launch and prints the authorization URL to stdout so it can be copied from a headless host. `--browser none` is accepted as a compatibility alias, and `MCPORTER_OAUTH_NO_BROWSER=1` / `true` / `yes` enables the same behavior by environment.
- In `--json --no-browser` mode, stdout contains a JSON object with `authorizationUrl` and `redirectUrl`; diagnostics stay off stdout so scripts can parse the result. Treat emitted authorization URLs as sensitive operational output.
- A configured server name is an OAuth trust boundary. Changing its URL clears cached tokens, dynamic client registration, PKCE verifier, and callback state from the shared vault and any `tokenCacheDir`; changing the URL back does not restore the old credentials, so re-authentication is required.
- Fresh dynamic client registrations may normalize an HTTP loopback callback's port. mcporter also accepts Fastmail's portless `localhost` representation of a requested `127.0.0.1` callback, while retaining the actual listener URI for authorization and token exchange. Other host, scheme, path, query, and fragment changes are not treated as equivalent. Cached registrations still undergo stale-callback checks when interactive authorization is needed; silent refresh keeps its existing client.
- `logout` removes the shared vault entry, legacy `~/.mcporter/<name>/` credential files, and recognized files in `tokenCacheDir` when present (`tokens.json`, client registration, PKCE/state). The cache directory and unrelated files stay.

### `mcporter config doctor`

- Prints the selected `--config` / `MCPORTER_CONFIG` override when present alongside default config locations, validates loaded definitions, and reports non-absolute stdio working directories. It does not modify configuration or credentials.

## Ad-hoc & Persistence

Use `--http-url` or `--stdio` with `list`, `call` or `auth`. Plain HTTP requires `--allow-http`. Add `--persist <path>` to save the definition. This replaces any same-name entry, including its environment and headers. See [ad-hoc servers](adhoc.md#save-a-server) for examples and credential handling.

## Requested OAuth Scopes

Use `oauthRequestedScope` (or `oauth_requested_scope`) on a server to request an exact, non-empty, space-separated scope string during authorization. This is useful for a read-only OAuth app when discovery advertises a provider's entire scope catalog:

```sh
mcporter config add slack-labs https://mcp.slack.com/mcp --auth oauth \
  --oauth-client-id YOUR_APP_ID \
  --oauth-requested-scope "search:read.public channels:history channels:read users:read"
mcporter config login slack-labs --no-browser
```

The setting persists per server and applies to every authorization URL, including later reauthorization and server scope challenges. It takes precedence over advertised scopes, `oauthScope`, and SDK-added `offline_access`; include `offline_access` yourself if your provider requires it for refresh tokens. A provider that requires other scopes can still reject the grant or a tool call; mcporter will not broaden the configured consent request automatically.

This controls authorization consent, not the provider's client-registration metadata or scopes already granted to cached tokens. After changing it, use `mcporter auth slack-labs --reset` to obtain a new grant; revoke old grants at the provider when needed. With the setting omitted, scope selection is unchanged. The existing `oauthScope` remains a client-metadata fallback for providers without usable discovery scope metadata.

## HTTP Compatibility

HTTP MCP servers normally use Node's built-in `fetch` for request/response traffic. MCPorter's optional long-lived SSE receive channel uses a separate HTTP/1.1 connection so an idle stream cannot occupy the request pool and stall later tool calls. Set `httpFetch: "default"` to opt out of that isolation and use the built-in fetch for every request.

If a provider rejects the built-in stack entirely but accepts plain Node `https.request` traffic, set `httpFetch: "node-http1"` on the server entry to force an HTTP/1.1 fetch implementation for all Streamable HTTP and SSE requests:

```jsonc
{
  "mcpServers": {
    "sunsama": {
      "baseUrl": "https://api.sunsama.com/mcp",
      "headers": { "Authorization": "Bearer ${SUNSAMA_TOKEN}" },
      "httpFetch": "node-http1",
    },
  },
}
```

The Sunsama endpoint is auto-detected and uses the all-request compatibility path by default.

The HTTP/1.1 path honors cancellation both while preparing a request body and while receiving a response. A request cancelled before its connection starts is not sent; cancelling an active SSE response closes its connection.

It decodes gzip, deflate, and Brotli response streams, including layered encodings, while preserving response headers. HTTP 301/302 redirects preserve non-POST methods such as session-termination DELETE; 303 redirects use GET except for HEAD.

Transport and SDK-managed OAuth requests use the SDK's same-origin redirect policy. Redirects that change the request method or leave the allowed origin fail with endpoint guidance. Same-origin 301/302 session-termination redirects preserve DELETE and remain supported.

## JSON Schema for IDE Support

mcporter provides a JSON Schema for config file validation and autocompletion. Add the `$schema` property to your config file:

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/openclaw/mcporter/main/mcporter.schema.json",
  "mcpServers": { ... }
}
```

For local development, you can reference the schema from the repo root:

```jsonc
{
  "$schema": "../mcporter.schema.json",
  "mcpServers": { ... }
}
```

The schema is auto-generated from the Zod validation schemas using `pnpm generate:schema`.

## Schema Reference

Use a `command` array for literal arguments. In a command string, quote Windows paths containing spaces. After JSON decoding, `"C:\Program Files\app\server.exe" "two words"` passes one argument and preserves the path separators. Quoted paths may start with a UNC prefix such as `"\\host\share\app.exe"`. Elsewhere in quotes, a backslash can escape whitespace, either quote, a slash, a backslash or a dollar sign.

Top-level structure:

| Key                    | Type     | Description                                                                                                                  |
| ---------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `mcpServers`           | object   | Map of server names → definitions. Required even if empty.                                                                   |
| `imports`              | string[] | Optional list of import kinds. Empty array disables imports entirely; omitting the key falls back to the default list.       |
| `oauthVaultEncryption` | string   | `"optional"` (default) or `"required"`; see [Vault Encryption](#vault-encryption). `MCPORTER_VAULT_ENCRYPTION` overrides it. |

Server definition fields (subset of what `RawEntrySchema` accepts):

| Field                                           | Description                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description`                                   | Free-form summary printed by `mcporter list`/`config list`.                                                                                                                                                                                                                                                                                                     |
| `baseUrl` / `url` / `serverUrl`                 | HTTPS or HTTP endpoint. `http://` requires `--allow-http` in ad-hoc mode but works in config if you explicitly set it.                                                                                                                                                                                                                                          |
| `command` / `args`                              | Stdio executable definition (string or array). Arrays are preferred because they avoid shell quoting issues.                                                                                                                                                                                                                                                    |
| `cwd`                                           | Working directory for stdio servers. A leading `~` is expanded to `$HOME`; relative paths resolve against the config file directory. Defaults to the config file directory when omitted.                                                                                                                                                                        |
| `env`                                           | Key/value pairs applied when launching stdio commands. Supports `${VAR}` interpolation and `${VAR:-fallback}` defaults. Existing process env values win over fallbacks.                                                                                                                                                                                         |
| `headers`                                       | Request headers for HTTP/SSE transports. Values can reference `$env:VAR` or `${VAR}` placeholders, which must be set at runtime or mcporter aborts with a helpful error.                                                                                                                                                                                        |
| `bearerTokenEnv` / `bearer_token_env`           | Name of the environment variable holding an HTTP/SSE [bearer token](#bearer-tokens-from-the-environment).                                                                                                                                                                                                                                                       |
| `httpHeaders`                                   | HTTP/SSE request headers [sent as written](#literal-headers-and-headers-from-the-environment), without placeholder expansion.                                                                                                                                                                                                                                   |
| `envHttpHeaders`                                | HTTP/SSE header names mapped to [environment variable names](#literal-headers-and-headers-from-the-environment). Unset or blank variables are optional.                                                                                                                                                                                                         |
| `auth`                                          | Recognizes `oauth` and `refreshable_bearer`. `oauth` runs the browser/client OAuth flow for HTTP transports; `refreshable_bearer` refreshes cached bearer tokens non-interactively before connecting.                                                                                                                                                           |
| `tokenCacheDir`                                 | Directory for OAuth tokens and schema caches; still honored, but mcporter now keeps a centralized vault in `~/.mcporter/credentials.json` or `$XDG_DATA_HOME/mcporter/credentials.json` when set (legacy per-server caches are auto-migrated). Supports `~` expansion.                                                                                          |
| `clientName`                                    | Optional identifier some servers use for telemetry/audience segmentation.                                                                                                                                                                                                                                                                                       |
| `protocolVersion` / `protocol_version`          | Protocol negotiation override: `auto` (the default), `legacy` for 2025-era protocol negotiation, or `2026-07-28` to require that modern revision.                                                                                                                                                                                                               |
| `chromeDevtoolsRelay` / `chrome_devtools_relay` | OpenClaw Chrome extension relay policy for eligible `chrome-devtools-mcp --autoConnect` stdio definitions: `prefer` (default), `require`, or `off`. Inherited process controls cannot override shared Chrome's canonical policy; configure intended controls on the canonical server definition. See the [daemon guide](daemon.md#existing-chrome-ownership).   |
| `oauthClientId`                                 | Pre-registered OAuth client id for providers that do not support dynamic client registration.                                                                                                                                                                                                                                                                   |
| `oauthClientSecretEnv`                          | Environment variable containing the OAuth client secret. Prefer this over committing `oauthClientSecret` directly.                                                                                                                                                                                                                                              |
| `oauthTokenEndpointAuthMethod`                  | Optional token endpoint auth method override, for example `client_secret_post` when the provider requires client credentials in the token request body.                                                                                                                                                                                                         |
| `oauthRedirectUrl`                              | Override the default localhost callback. Required for many pre-registered OAuth apps because the provider must allowlist the exact redirect URI. Also useful when tunneling OAuth through Codespaces or remote dev boxes.                                                                                                                                       |
| `oauthCallbackListen`                           | `host:port` (or `[ipv6]:port`) the OAuth callback server listens on instead of the `oauthRedirectUrl` host and port. Use it when a proxy forwards the redirect to this machine, for example a remote dev box whose `https://<box>-<port>.example.com/callback` reaches `127.0.0.1:<port>`; the redirect URL is then sent to the provider exactly as configured. |
| `oauthClientMetadataUrl`                        | Optional HTTPS Client ID Metadata Document URL. When the authorization server supports URL-based client identity, the SDK uses this URL as the client id; otherwise it falls back to dynamic client registration.                                                                                                                                               |
| `oauthScope`                                    | Optional explicit OAuth scope string. If omitted, mcporter lets the MCP SDK derive scope from server/auth metadata. Use this as an escape hatch for providers that require explicit scopes but don’t publish `scopes_supported`.                                                                                                                                |
| `oauthRequestedScope`                           | Exact, non-empty, space-separated scope string for authorization consent; overrides discovery, scope challenges, and automatic `offline_access`. Omit to retain default negotiation. CLI: `config add --oauth-requested-scope "scope1 scope2"`.                                                                                                                 |
| `oauthCommand.args`                             | For STDIO servers that ship a custom auth subcommand (e.g., Gmail MCP). mcporter will spawn the stdio command with these args when you run `mcporter auth <name>`, so you don’t need to call `npx ... auth` manually.                                                                                                                                           |
| `refresh`                                       | Explicit token refresh settings for `auth: "refreshable_bearer"`. Supports `tokenEndpoint`, `clientIdEnv`, `clientSecretEnv`, `clientAuthMethod`, `refreshSkewSeconds`, and `accessTokenEnv` (plus snake_case aliases).                                                                                                                                         |
| `allowedTools` / `allowed_tools`                | Optional exact-name allowlist. Only listed tools appear in `mcporter list` and can be called. An empty array blocks all tools. Cannot be combined with `blockedTools`.                                                                                                                                                                                          |
| `blockedTools` / `blocked_tools`                | Optional exact-name blocklist. Listed tools are hidden from `mcporter list` and rejected by `mcporter call`. Cannot be combined with `allowedTools`.                                                                                                                                                                                                            |

mcporter normalizes headers to include `Accept: application/json, text/event-stream` automatically, matching the runtime’s streaming expectations.
String-valued config fields support `${VAR}` and `${VAR:-fallback}` placeholders. Secret-bearing `headers`, `env`, and bearer-token placeholders are preserved in `config get`/`config list` output and resolved only when the transport runs; `*Env` fields name environment variables and are not expanded.

### Bearer tokens from the environment

Use `mcporter config add example https://example.com/mcp --bearer-token-env EXAMPLE_TOKEN` to save the variable name. Set `EXAMPLE_TOKEN` to the bare token. MCPorter sends `Authorization: Bearer <token>` over HTTP and SSE. If the value already starts with `Bearer ` in any letter case, MCPorter sends it unchanged. An unset or blank value stops the connection and names the variable, even when a cached OAuth token exists.

For another scheme or a complete header value, use `"headers": { "Authorization": "$env:EXAMPLE_AUTH" }` on its own. Explicit header templates keep their existing substitution rules. Older imports copied as `$env:VAR` remain literal headers. To use a bare token with those entries, replace the header with `"bearerTokenEnv": "VAR"` or copy the original import again.

For keep-alive HTTP servers, an older running daemon cannot apply this setting. If the client reports that the daemon needs updating, let active calls finish, run `mcporter daemon stop`, then retry with the updated client. Other servers can continue using the existing daemon.

### Literal headers and headers from the environment

`headers` values are templates. Two other fields follow Codex's `http_headers` and `env_http_headers`:

```json
{
  "mcpServers": {
    "example": {
      "baseUrl": "https://example.com/mcp",
      "httpHeaders": { "X-Region": "eu", "X-Api-Key": "static-key" },
      "envHttpHeaders": { "X-Api-Key": "EXAMPLE_API_KEY" }
    }
  }
}
```

- `httpHeaders` values are sent as written. Text such as `${VAR}` is not expanded.
- `envHttpHeaders` maps a header name to an environment variable name. If the variable is unset or blank, the `httpHeaders` value for that header is used. With no such value, the header is left out.
- Names are matched regardless of case. A header also set in `headers`, `bearerToken` or `bearerTokenEnv` uses that value instead.
- Entries that are not valid HTTP headers are skipped.
- Both fields are sent only with MCP requests, not with OAuth discovery, registration or token requests.
- mcporter 0.20.1 and older ignored these two names. If a saved config already has them, they now take effect.
- Saved configs and generated CLIs contain `httpHeaders` values in full. Use `envHttpHeaders` for secrets before you share either.

As with `bearerTokenEnv`, an older running daemon cannot apply these fields to keep-alive servers and must be stopped first.

### Keep-alive idle timeout

Generic keep-alive servers stop after **four idle hours** (14,400,000 ms) by default. This includes `"lifecycle": "keep-alive"`, `{ "mode": "keep-alive" }` and built-in keep-alive defaults. The timer starts after all queued and active calls finish. The next call starts a fresh session, so server-side state can be lost.

Set `lifecycle.idleTimeoutMs` to a positive integer in milliseconds to choose another deadline. Set it to `0` to keep a session indefinitely across idle gaps.

```json
{
  "mcpServers": {
    "workspace": {
      "command": "workspace-mcp",
      "lifecycle": { "mode": "keep-alive", "idleTimeoutMs": 0 }
    }
  }
}
```

The opt-out disables idle expiry only. Daemon shutdown and capacity limits still apply. Older clients reject zero in configuration, so upgrade clients that read the file before adding it. Existing-Chrome owners remain retained. Unknown outcomes and failed retirements block automatic retirement.

Plain `chrome-devtools-mcp` launches without auto-connect, connection or browser-selection flags, or ambiguous wrappers follow the generic lifecycle and require no canonical Chrome owner configuration. Connection selectors and ambiguous wrappers remain refused even without a reserved owner. Top-level `daemonIdleTimeoutMs` (or `daemon_idle_timeout_ms`) controls host shutdown only from the selected canonical OS-user config, and only without active calls, a Chrome owner, unknown outcomes or failed retirement. Project settings cannot stop the shared host. See [daemon lifecycle](daemon.md).

### Refreshable Bearer Tokens

Use `auth: "refreshable_bearer"` when you already seeded OAuth tokens with `mcporter vault set <server>` or `tokenCacheDir`, and the server should receive only a fresh bearer token at runtime. HTTP servers get `Authorization: Bearer <token>` when no authorization header is already configured. STDIO servers require `refresh.accessTokenEnv`; mcporter refreshes before spawning the process and injects that env var with the raw access token.

```json
{
  "mcpServers": {
    "example": {
      "command": "uvx",
      "args": ["example-mcp-server"],
      "auth": "refreshable_bearer",
      "refresh": {
        "tokenEndpoint": "https://api.example.com/oauth/token",
        "clientIdEnv": "EXAMPLE_CLIENT_ID",
        "clientSecretEnv": "EXAMPLE_CLIENT_SECRET",
        "clientAuthMethod": "client_secret_basic",
        "refreshSkewSeconds": 300,
        "accessTokenEnv": "EXAMPLE_ACCESS_TOKEN"
      }
    }
  }
}
```

For keep-alive stdio servers, refresh happens before process start. If that process cannot read updated credentials after startup, use `lifecycle: "ephemeral"` or restart the daemon before the injected token expires.

## Imports & Conflict Resolution

- `pathsForImport(kind, rootDir)` determines every candidate path. mcporter searches the repo first, then user-level directories, and stops at the first file that parses.
- Entries pulled from imports are treated as read-only snapshots. The merge process keeps the first definition for each name; later sources with the same name are skipped until you override locally.
- To copy an imported entry, either run `mcporter config import <kind> --copy --filter name` or use `mcporter config add name --copy-from kind:name`. The copy operation writes through the same JSON normalization stack, so the resulting file matches our schema even if the source format was TOML (Codex) or legacy JSON shapes (`servers` vs `mcpServers`).

## Project vs. Machine Layers

- Keep `config/mcporter.json` under version control. Encourage contributors to add sensitive data via env vars (`${LINEAR_API_KEY}`) rather than inline secrets.
- For pre-registered OAuth apps, store the public `oauthClientId` in config and point `oauthClientSecretEnv` at a local environment variable. `oauthClientSecret` is supported for private machine-local configs but should not be committed.
- For headless deployments that already have OAuth credentials, run `mcporter vault set <server> --tokens-file <path>` or `mcporter vault set <server> --stdin` with a JSON payload shaped like `{ "tokens": { ... }, "clientInfo": { ... } }`. This lets mcporter compute the vault key from the resolved server definition instead of duplicating that internal format in scripts.
- `vault set` normalizes token expiry the same way a live OAuth exchange does, and the payload decides which reading applies:
  - `expires_at` (or `expiresAt`), a Unix timestamp in seconds, is stored verbatim. Supply it whenever the credentials were issued before this import — a token response saved to disk an hour ago, replayed from a secret manager, or copied between machines.
  - `expires_in` alone is interpreted as **lifetime remaining at import time**, because the payload carries no issuance timestamp. Importing a stale response under this reading marks an already-dead token as live, and `refreshable_bearer` will hand it to the server rather than refreshing first.

  Scripts that seed credentials straight out of a token endpoint can keep sending `expires_in`. Anything that stores a token response and replays it later should convert once at capture time — `expires_at = <issued_at> + expires_in` — and send that instead.

- Machine-specific additions can live in `~/.mcporter/local.json` or `$XDG_CONFIG_HOME/mcporter/local.json`; point `mcporter config --config ~/.mcporter/local.json add ...` there when you prefer not to touch the repo. Since the runtime only watches one config at a time, CI jobs should always pass `--config config/mcporter.json` (or run from the repo root) for deterministic behavior.
- OAuth tokens, cached server metadata, and generated CLIs should remain outside the repo (`~/.mcporter/...` or the matching `XDG_*_HOME/mcporter/...`, plus `dist/`).

## Vault Encryption

> **Before opting in:** upgrade and restart every CLI, daemon, and generated CLI that shares the vault or a `tokenCacheDir`. Older binaries do not enforce encryption: re-authentication can silently put plaintext credentials back on disk. A format marker cannot stop already-released code from doing that. Do not downgrade or mix those versions against an encrypted profile; use the isolated rollback procedure below.

The OAuth vault (`credentials.json`, see the XDG table above) is plaintext JSON by default. Set `MCPORTER_VAULT_PASSWORD` to store each secret value in it (`access_token`, `refresh_token`, `id_token`, `client_secret`, `registration_access_token`, the PKCE verifier and OAuth state) as an RFC 7516 JWE compact string in place: `PBES2-HS512+A256KW`, `A256GCM`, 8192 PBKDF2 iterations. The JSON document retains version 2 and gains an `encryption: { "version": 1 }` marker; server names, URLs, client IDs and timestamps stay readable, and any JOSE library can decrypt a value with the password (`jose` for Node needs `PBES2-HS512+A256KW` in `keyManagementAlgorithms`). The password must be generated, not chosen: with 8192 key-derivation iterations its randomness is the whole protection against an offline guess at a copied file. It must be at least 32 characters; `openssl rand -base64 32` produces a suitable value.

- Existing plaintext values are read as before and encrypted the next time a login is added or renewed (a token refresh, `mcporter auth`, `mcporter vault set`); until then they stay plain. `mcporter config doctor` shows how many values are still plain, in the vault and in each configured `tokenCacheDir`.
- Once marked, the vault requires the password even after its last entry is cleared. A `tokenCacheDir` records the same choice in `encryption.json`. Supporting versions refuse unknown encryption-marker versions without repairing or overwriting them. Sealed values from unmarked stores are also recognized and refused without the password.
- There is no password rotation: with a new password the stored values no longer open; run `mcporter vault clear <server>` and log in again. Restart `mcporter daemon` after changing these variables.
- `oauthVaultEncryption: "required"` in `mcporter.json` (or `MCPORTER_VAULT_ENCRYPTION=required`, which overrides the config key) refuses every vault operation while the password is unset, so a cleared environment cannot write plaintext values. Default `optional`. The config key applies to servers defined in config; ad-hoc servers (`mcporter auth <url>`) follow `MCPORTER_VAULT_ENCRYPTION` only. A CLI generated with `mcporter generate-cli` embeds the policy of the config file or definition it was generated from, and generating under `required` needs the password set, because tool discovery goes through the vault.
- Tokens saved by older versions under `~/.mcporter/<server>/` are copied into the vault the first time the server is used, as before. With the password set the old plaintext files are removed after the copy; without it they stay.
- Servers with a `tokenCacheDir` get the same treatment: the secret values in `tokens.json`, `client.json`, `code_verifier.txt` and `state.txt` are encrypted, and the first write with the password set (any write, including the discovery metadata) encrypts every one of those files that is still plain; the other files there are not secrets. Without the password, a directory that holds encrypted values refuses every write and delete and is never modified, as the vault is. The `required` policy refuses the directory too, and a plaintext directory never hides a vault that needs the password.
- Stdio MCP servers, whether started directly or by the keep-alive daemon, and the OAuth auth helper are started without `MCPORTER_VAULT_PASSWORD` and `MCPORTER_VAULT_ENCRYPTION` in their environment; everything else they inherit is unchanged, and a value set in a server's own `env` still applies.

### Downgrade and rollback

There is no in-place plaintext downgrade or password rotation command. Unsetting the password is not a rollback. The markers protect supporting versions, but old binaries ignore them (and an unknown top-level vault version is treated as corrupt and rewritten by those binaries). Neither the marker nor `required` can impose a policy on code released before this feature.

To run an older version safely, stop the daemon and all consumers of the encrypted profile, preserve that profile and its password, and run the older binary with a **different `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME`**. Use a fresh config in that profile; remove or change every explicit `tokenCacheDir` so it cannot point back into the encrypted profile. Authenticate again there, accepting that the old version stores those new credentials in plaintext. Do not copy encrypted credentials into the old profile. To roll forward, stop the old consumers, restore the original environment and password, and restart the supporting version against the preserved encrypted profile.

If an older consumer has already written plaintext into the encrypted profile, stop it, restore the supporting version and password, and trigger a credential write to seal the whole store again. Run `mcporter config doctor` to check for residue. Sealing cannot undo exposure in backups or copies made during that window; revoke affected credentials at their providers if needed.

## Validation & Troubleshooting

- `mcporter list --http-url ...` refuses to auto-run OAuth to keep listing commands quick; use `mcporter config login ...` or `mcporter auth ...` to finish credential setup.
- When env placeholders are missing, commands fail fast with the exact variable name. Add the variable or wrap it in `${VAR:-fallback}` to provide defaults.
- Temporary server environment overrides are removed after connection setup, including when a later override fails validation or resolution. Values inherited from the process keep their existing precedence.
- Use `mcporter config get <name>` to confirm where a server came from. If a teammate’s Cursor config keeps overriding your local entry, reorder the `imports` array to move Cursor later or set it to `[]` to disable imports entirely.
- `docs/adhoc.md` covers deeper debugging, including tmux workflows and OAuth promotion logs.
