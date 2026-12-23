---
summary: 'Quick reference for mcporter subcommands, their arguments, and shared global flags.'
read_when:
  - 'Need a refresher on available CLI commands'
---

# mcporter CLI Reference

A quick reference for the primary `mcporter` subcommands. Each command inherits
`--config <file>` and `--root <dir>` to override where servers are loaded from.

Use `mcporter help config remove` or `mcporter config remove --help` for command-specific help. A standalone `--help` or `-h` anywhere before `--` wins even in a value position, prints help and exits 0 before config discovery or command execution.

Options that take values accept `--flag value` and `--flag=value`. Missing, empty and whitespace-only values or targets exit 1. Omit optional arguments to select defaults. Negative numbers, IDs and text such as `--query "- first item"` work with a space. A registered flag or a token shaped like a long option such as `--jsn` cannot supply a separate value. To pass one literally, use `--stdio-arg=--verbose` or `--query=--help`. The single `-` still reads JSON from stdin on `call --args -`, `--params -` and `--json -`.

Use `--` to pass literal arguments to `call`, the stdio command in `config add`, or the child process in `record` and `replay`. These arguments can include empty strings, `--help` and global flags. Quoted empty arguments inside stdio command strings also retain their positions. To disambiguate a server name or path that matches an option, put it after `--`, as in `mcporter config get -- --name` or `mcporter vault set --stdin -- --name`.

## `mcporter list [server]`

List accepts one target. Extra targets and unknown options fail with a usage error before discovery; exact configured server names beginning with hyphens remain valid.

Text listings show plain server and tool metadata. If a name changes for
display, the listing omits its call example. Use `--json` for the exact names,
descriptions and schema fields.

- Without arguments, lists every configured server (with live discovery + brief
  status).
- With a server name, prints TypeScript-style signatures for each tool, doc
  comments, optional summaries, and any server `instructions` returned during
  MCP initialization.
- With `server.tool`, prints just that tool; combine with `--schema` for a single
  tool schema.
- Add `--brief` or `--signatures` with a server or `server.tool` target to keep
  the server header/instructions and print compact signatures without doc
  comments, examples, or schemas.
- Add `--status` with a server target to print only the concise status row
  instead of full tool docs.
- Add `--exit-code` to make the command exit 1 when any checked server is
  unhealthy, or `--quiet` to suppress output and imply `--exit-code`.
- Hidden alias: `list-tools` (kept for muscle memory; not advertised in help output).
- Hidden ad-hoc flag aliases: `--sse` for `--http-url`, `--insecure` for `--allow-http` (for plain HTTP testing).
- Flags:
  - `--brief` – compact single-server output; cannot be combined with `--json`,
    `--schema`, `--verbose`, or `--all-parameters`.
  - `--signatures` – alias for `--brief`.
  - `--all-parameters` – include every optional parameter in the signature.
  - `--schema` – pretty-print the JSON schema for each tool.
  - `--status` – check server status only; cannot be combined with `--brief`,
    `--schema`, or `--all-parameters`.
  - `--exit-code` – exit 1 when any checked server is unhealthy.
  - `--quiet` – suppress output and exit 1 when any checked server is unhealthy.
  - `--timeout <ms>` – override the per-server list deadline; `MCPORTER_LIST_TIMEOUT` provides the environment override. Defaults to 30 s, or 300 s for Chrome auto-connect to cover cumulative relay startup.
  - `--no-oauth` – never start an interactive OAuth flow; use cached
    tokens only while keeping eligible connections pooled.

## `mcporter call <server.tool>`

A text-only response with an empty string prints a blank line. An empty placeholder alongside an image or resource link keeps the other content visible. The same rules apply to generated CLIs. Stdio diagnostics, including `MCPORTER_STDIO_TRACE=1` output, go to stderr so the result on stdout can be piped to another program.

- Invokes a tool once and prints the response. For a server with only one tool, `mcporter call --server demo` can infer the tool name. Pass positional arguments with pseudo-TS syntax or after `--`.
- Useful flags:
  - `--server`, `--tool` – alternate way to target a tool.
  - `--args <json>`, `--params <json>`, `--json <json>` – provide a JSON object payload. Missing or invalid payloads produce a usage error. To request JSON output, use `--output json`.
  - `--` – stop flag parsing so remaining tokens stay literal positional values.
  - `--timeout <ms>` – override the call timeout (60 s normally, 300 s for Chrome auto-connect to cover cumulative relay startup); `MCPORTER_CALL_TIMEOUT` provides the equivalent environment override.
  - `--output text|markdown|json|raw` – choose how to render the `CallResult`.
  - `--save-images <dir>` – persist image content blocks to files under the specified directory.
  - `--raw-strings` – disable numeric coercion for flag-style and positional values.
  - `--no-coerce` – disable all flag-style/positional value coercion.
  - `key=@path` / `--key @path` – read a named UTF-8 string argument from a file; prefix with `@@` for a literal leading `@`.
  - Generic long tool flags are validated against the selected tool schema before dispatch.
  - `--tail-log` – print up to the last 20 lines from the final 1 MiB of a regular log file returned by the tool. Special files are refused.
  - `--no-oauth` – never start an interactive OAuth flow; use cached
    tokens only while keeping eligible connections pooled.

## `mcporter resource <server> [uri]`

- Lists resources exposed by a server when no URI is provided.
- Reads an MCP resource when `uri` is provided and renders text, markdown, JSON,
  or raw output using the same output formatter as `mcporter call`.
- Hidden alias: `resources`.
- Useful flags:
  - `--output auto|text|markdown|json|raw` – choose how to render the response.
  - `--json` – shortcut for `--output json`.
  - `--raw` – shortcut for `--output raw`.
  - `--no-oauth` – never start an interactive OAuth flow; use cached
    tokens only while keeping eligible connections pooled.

## `mcporter serve [--servers a,b,c] [--stdio | --http <port>]`

- Exposes daemon-managed keep-alive servers as one MCP server for clients that
  consume MCP over stdio or Streamable HTTP.
- `tools/list` queries the daemon for each selected server and publishes tools
  as `server__tool`; `tools/call` strips the prefix and routes the call through
  the daemon.
- A selected server that fails to list (for example, one that still needs
  OAuth while `MCPORTER_OAUTH_NO_BROWSER=1` is set) contributes no tools and is
  reported on stderr as `[mcporter] serve: skipping tools from '<server>': …`;
  the other servers' tools are still published. `tools/list` returns an error
  only when every selected server fails, so a single-server bridge still
  surfaces the real error.
- In HTTP mode, `/mcp` keeps the aggregate namespaced bridge, while
  `/mcp/<server>` exposes one selected keep-alive server with its original,
  unprefixed tool names.
- Only configured keep-alive servers participate. Add
  `"lifecycle": "keep-alive"` to a server definition when you want it managed
  by the daemon.
- Flags:
  - `--stdio` – serve MCP over stdio; this is the default and is the mode to
    register with Claude Code, Codex, and similar clients.
  - `--http <port>` – serve MCP Streamable HTTP on `/mcp` and
    `/mcp/<server>`, bound to `127.0.0.1` by default.
  - `--host <host>` – override the HTTP bind host when you intentionally need a
    non-local listener.
  - `--allow-host <name[:port]>` – accept an additional HTTP host or browser
    origin. Repeat for multiple names. Omit the scheme. A name alone matches
    any port. Include a port to restrict that entry to one port.
  - `--servers <csv>` – expose only the listed keep-alive server names.

### Forwarded ports and host names

The bridge accepts `localhost` and IPv4 or bracketed IPv6 addresses on any
port, plus the configured bind name on its listening port. Other names need
an exact `--allow-host` entry. The HTTP 403 response and stderr identify a
refused name and show the option to add if you recognize it.

- **SSH tunnel or container port mapping** — A client can use `localhost:9000`,
  `127.0.0.1:9000` or `[::1]:9000` for a bridge listening on port 8080.
  No extra flag is needed. For Docker's named gateway, add
  `--allow-host host.docker.internal`.
- **LAN or Tailscale** — To serve two names, run
  `mcporter serve --http 8080 --host 0.0.0.0 --allow-host mymac.local --allow-host mymac.tail.example:8080`.
  A wildcard bind selects network interfaces. It does not accept arbitrary names.
- **Reverse proxy** — For a TLS proxy at `https://tools.example` forwarding to
  `http://127.0.0.1:8080`, use `mcporter serve --http 8080 --allow-host tools.example`.
  If the proxy rewrites `Host` to the loopback address, `--allow-host tools.example:443`
  suffices for the browser origin.

Clients may omit `Origin`. When present, it must match the HTTP request's
origin or name an explicitly allowed HTTP or HTTPS host and port. Default
ports are 80 and 443 respectively. The automatic IP and `localhost` rule
applies only to `Host`. These checks do not authenticate clients. Keep the
loopback bind unless you control access to the listener.

## `mcporter generate-cli`

- Produces a standalone CLI for a single MCP server (optionally bundling or
  compiling with Bun).
- Key flags:
  - `--server <name>` (or inline JSON) – choose the server definition.
  - `--command <url|command>` – point at an ad-hoc HTTP endpoint (include `https://` or use `host/path.tool`) or a stdio command (anything with spaces, e.g., `"npx -y chrome-devtools-mcp@latest"`). If you omit `--command`, the first positional argument is inspected: whitespace → stdio, otherwise the parser probes for HTTP/HTTPS and falls back to config names.
  - `--output <path>` – where to write the TypeScript template.
  - `--bundle [path]` – emit a bundle (Node/Bun) ready for `bun x`.
  - `--bundler rolldown|bun` – pick the bundler implementation (defaults to Rolldown unless the runtime resolves to Bun, in which case Bun’s bundler is used automatically; still requires a local Bun install).
  - `--compile [path]` – compile with Bun (implies `--runtime bun`).
  - `--include-tools <a,b,c>` – only generate subcommands for the specified tools (exact MCP tool names). It is an error if any requested tool is missing.
  - `--exclude-tools <a,b,c>` – generate subcommands for every tool except the ones listed. Unknown tool names are ignored. If all tools are excluded, generation fails.
  - `--include-tools` and `--exclude-tools` are mutually exclusive.
  - `--timeout <ms>` / `--runtime node|bun` – shared via the generator flag
    parser so defaults stay consistent.
  - `--from <artifact>` – reuse metadata from an existing CLI artifact (legacy
    `regenerate-cli` behavior, must point at an existing CLI).
  - `--dry-run` – print the resolved `mcporter generate-cli ...` command without
    executing (requires `--from`).
  - Positional shorthand: `npx mcporter generate-cli linear` uses the configured
    `linear` definition; `npx mcporter generate-cli https://example.com/mcp`
    treats the URL as an ad-hoc server definition.

## `mcporter emit-ts <server>`

- Emits TypeScript definitions (and optionally a ready-to-use client) describing
  a server’s tools. This reuses the same formatter as `mcporter list` so doc
  comments, signatures, and examples stay in sync.
- Modes:
  - `--mode types --out <file.d.ts>` (default) – export an interface whose
    methods return `Promise<CallResult>`, with doc comments and optional
    summaries.
  - `--mode client --out <file.ts>` – emit both the interface (`<file>.d.ts`)
    and a factory that wraps `createServerProxy`; each method takes one
    arguments object and resolves to `CallResult`.
- Other flags:
  - `--include-optional` (alias `--all-parameters`) – show every optional field.
  - `--types-out <file>` – override where the `.d.ts` sits when using client
    mode.

For more detail about configuration and OAuth flows, see `docs/config.md` and
the command-specific docs under `docs/`.
