---
summary: 'Where mcporter looks for external MCP configs and the formats each import kind understands.'
read_when:
  - 'Investigating missing imported servers'
  - 'Adding or modifying config import kinds'
---

# Import Reference

mcporter merges your local `config/mcporter.json` with editor- or tool-specific config files so you can reuse servers without copying them manually. This document spells out the supported formats, the directories we scan for each import kind, and how precedence works.

## Import Pipeline

1. Each resolved home or project config layer supplies its own imports (an explicit `--config` selects only that file). A non-empty `"imports"` array puts those kinds first, followed by any omitted defaults. Without the array, the order is `["cursor", "claude-code", "claude-desktop", "codex", "windsurf", "opencode", "vscode", "zed"]`.
2. For each import kind, we read its candidate paths in order, starting with project-relative paths when supported. Every readable file contributes entries. Names collide on a “first wins” basis—once an imported name is merged, later imports with the same name are ignored unless the local config defines an override.
3. Finally, any servers declared inside `mcpServers` take precedence over imports regardless of the order above.

Set `"imports": []` to disable imports for that config layer. A non-empty subset (for example `["cursor", "codex"]`) changes priority; it does not restrict discovery to those kinds.

## Supported Formats

Codex TOML files may start with a UTF-8 byte order mark, as can JSON imports.

- **JSON containers**: Cursor, Claude Code, Windsurf, and VS Code configs use JSON. We accept three shapes:
  - Root-level dictionary where each key is a server (`{ "my-server": { ... } }`).
  - `{ "mcpServers": { ... } }` (Cursor-style).
  - `{ "servers": { ... } }` (older VS Code previews).
- **Zed**: Zed's `settings.json` uses a `{ "context_servers": { ... } }` container. Only entries in that object are imported; other editor settings are ignored.
- **TOML container**: Codex uses TOML files with `[mcp_servers.<name>]` tables. Only `.codex/config.toml` is recognized.
- **Bearer tokens**: Codex's `bearer_token_env_var` and imported `bearerTokenEnv` or `bearer_token_env` fields map to [`bearerTokenEnv`](config.md#bearer-tokens-from-the-environment). Both `config import --copy` and `config add --copy-from` save the variable name. The runtime adds the Bearer scheme to a bare token and preserves any existing Bearer prefix regardless of case.
- **Shared fields**: We convert JSON/TOML entries into mcporter’s schema, honoring `baseUrl`, `command` (string or array), `args`, `headers`, `env`, `bearerToken`, `bearerTokenEnv`, `description`, `tokenCacheDir`, `clientName`, `oauthClientId`, `oauthClientSecretEnv`, `oauthTokenEndpointAuthMethod`, and `auth`. Extra properties are ignored.
- **Environment placeholders**: Imported `headers` and `env` values support `${VAR}`, `${VAR:-fallback}`, and whole-value `$env:VAR`. The `${env:VAR}` form used by some clients is not expanded; mcporter reports the supported alternatives before starting a request or child process.

## Import Support Matrix

| Kind             | Typical owner         | Format                           | Project paths                                                              | User paths                                                                                                                                                                                          | Notes                                                                                                                                  |
| ---------------- | --------------------- | -------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `cursor`         | Cursor IDE            | JSON (`mcpServers`)              | `.cursor/mcp.json`                                                         | macOS/Linux: `${XDG_CONFIG_HOME:-~/.config}/Cursor/User/mcp.json`<br>Windows: `%APPDATA%/Cursor/User/mcp.json`                                                                                      | Mirrors Cursor’s “MCP Servers” panel. Per-workspace files override the global file when both exist.                                    |
| `claude-code`    | Claude Code (browser) | JSON (`mcpServers`)              | `.claude/settings.local.json`, `.claude/settings.json`, `.claude/mcp.json` | `~/.claude/settings.json`, `~/.claude/mcp.json`, `~/.claude.json`                                                                                                                                   | `settings.local.json` (ignored by git) overrides `settings.json`, which is the shared project config; both beat the legacy `mcp.json`. |
| `claude-desktop` | Claude Desktop        | JSON (`mcpServers`)              | —                                                                          | macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`<br>Windows: `%APPDATA%/Claude/claude_desktop_config.json`<br>Linux: `~/.config/Claude/claude_desktop_config.json`          | Desktop Claude stores all servers per-machine, so there’s no project-relative file.                                                    |
| `codex`          | Codex                 | TOML (`[mcp_servers.*]`)         | `.codex/config.toml`                                                       | `~/.codex/config.toml`                                                                                                                                                                              | Only `config.toml` is recognized; the deprecated `mcp.toml` filename is ignored.                                                       |
| `windsurf`       | Codeium Windsurf      | JSON (`mcpServers`)              | —                                                                          | Windows: `%APPDATA%/Codeium/windsurf/mcp_config.json`<br>macOS/Linux: `~/.codeium/windsurf/mcp_config.json`                                                                                         | Global-only config managed by Codeium.                                                                                                 |
| `opencode`       | OpenCode              | JSON/JSONC (`mcp`)               | `opencode.json`, `opencode.jsonc`                                          | `OPENCODE_CONFIG` override<br>`OPENCODE_CONFIG_DIR/opencode.json(c)`<br>macOS/Linux: `${XDG_CONFIG_HOME:-~/.config}/opencode/opencode.json(c)`<br>Windows: `%APPDATA%/opencode/opencode.json(c)`    | Accepts comment-friendly `.jsonc` files and honors OpenCode’s precedence env vars.                                                     |
| `vscode`         | VS Code MCP extension | JSON (`mcpServers` or `servers`) | —                                                                          | macOS: `~/Library/Application Support/Code(/Code - Insiders)/User/mcp.json`<br>Windows: `%APPDATA%/Code(/Code - Insiders)/User/mcp.json`<br>Linux: `~/.config/Code(/Code - Insiders)/User/mcp.json` | Stable precedes Insiders; later files contribute unique server names.                                                                  |
| `zed`            | Zed                   | JSON (`context_servers`)         | —                                                                          | macOS: `~/.config/zed/settings.json`<br>Linux: `${XDG_CONFIG_HOME:-~/.config}/zed/settings.json`<br>Windows: `%APPDATA%/Zed/settings.json`                                                          | Imports user settings only; Zed project settings do not support MCP servers.                                                           |

> Tip: mcporter resolves `~` and `$XDG_CONFIG_HOME` inside these paths automatically, so you can rely on the same `imports` list across platforms.
>
> Claude tip: keep shared servers in `.claude/settings.json` and stash personal tweaks or credentials in `.claude/settings.local.json`, which Claude auto-ignores in git.

## Default Order & Overrides

- When `config/mcporter.json` omits the `"imports"` key, we load imports in this order: `["cursor", "claude-code", "claude-desktop", "codex", "windsurf", "opencode", "vscode", "zed"]`.
- If you set a non-empty `"imports"` array, mcporter appends any missing defaults after your list, so shared presets stay available without extra JSON churn.
- Set `"imports": []` to disable auto-merging entirely (handy for CI or projects that want deterministic configs).

## Verifying & Troubleshooting

- Run `mcporter config list --source import --json` to inspect imported definitions without contacting servers.
- Use `mcporter list --verbose` to inspect effective servers and their configuration sources, including local overrides.
- If a server is defined in multiple tools (e.g., Cursor and OpenCode), the first import in the list wins. Reorder `"imports"` or copy the entry locally via `mcporter config import <kind> --copy` to break ties.
- When debugging OpenCode, remember that `OPENCODE_CONFIG` beats every other path. Clearing or overriding that env var is often the fastest way to validate changes.
- When tests need deterministic data, follow `tests/config-imports.test.ts`—it copies fixtures into a fake home directory and asserts the merged server order. Mirror that pattern when adding new import kinds.

Keeping this reference up to date is the best way to prevent “my editor has servers but mcporter can’t see them” bug reports. If you add a new import kind, update this table, add fixtures under `tests/fixtures/imports`, and document the format here.
