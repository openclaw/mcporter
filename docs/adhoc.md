---
summary: 'How to use mcporter’s ad-hoc HTTP/stdio flags to try MCP servers without editing config files.'
read_when:
  - 'Exploring or debugging unknown MCP endpoints'
---

# Ad-hoc MCP Servers

Pass an HTTP endpoint or stdio command to `list`, `call` or `auth` to use a server without adding it to your config. Repeat the target on each invocation until you save the definition.

## Entry Points

```sh
mcporter list https://mcp.linear.app/mcp
mcporter list --http-url https://mcp.linear.app/mcp --name linear
```

Only run commands you trust. Even `list --stdio` starts the supplied command without prompting. From an MCPorter checkout, try the read-only fixture below. The second command prints a JSON object whose `project_id` is the string `"730027840032501799"`.

```sh
mcporter list --stdio "node tests/fixtures/precision-rpc.mjs" --name demo --brief
mcporter call --stdio "node tests/fixtures/precision-rpc.mjs" --name demo --tool read --args '{"string":true}' --output json
```

Value-taking flags also accept `--flag=value`. For example, `--stdio-arg=--port=3000` passes `--port=3000` intact. Put literal tool arguments after `--`.

Use `list --json` for machine-readable status. For transport errors, `call --output json`, `call --output raw` and `auth --json` report the server, tool and issue.

## Transport Detection

Quoted empty arguments in `--stdio` command strings are preserved: `--stdio 'node server.mjs --label ""'` passes an empty label. The first token must be a nonempty executable. The same rules apply to `generate-cli --command` strings.

- **HTTP(S)**: Providing a URL defaults to the streamable HTTP transport. `https://` works out of the box; `http://` requires `--allow-http` (or the hidden alias `--insecure`) to acknowledge cleartext traffic. The `--sse` flag is a hidden alias for `--http-url` to match older examples. Use repeatable `--header KEY=value` flags for private servers that require headers such as `Authorization`, `X-API-Key`, or tenant selectors.
- **STDIO**: Supplying `--stdio` (a command string, optionally with repeatable `--stdio-arg <value>`) selects the stdio transport. Your current shell environment is inherited automatically; use `--env KEY=value` only when you need to inject/override specific variables (and `--cwd` to change directories).
- **Conflict guard**: Passing both URL and stdio flags errors out so we don’t guess.

## Naming & Identity

`mcporter auth <name>` uses the same server-name corrections and suggestions as `list`. Diagnostics go to stderr, including with `--json`. Names with no ASCII letters or digits receive suggestions only; an exact configured name always takes precedence.

`--name` sets the server name for the current command. Otherwise MCPorter derives a name from the host and path or from the executable and script. Use the same name and target when authenticating. For example, after listing the Linear URL above with `--name linear`, use `mcporter auth https://mcp.linear.app/mcp --name linear`.

### Save a server

`--persist <path>` requires a destination. It creates a missing file or replaces the entire entry for the selected name in an existing JSON object. Other servers stay intact. If `mcpServers` is present it must be an object. A malformed destination fails without being overwritten.

```sh
mcporter list --stdio "node tests/fixtures/precision-rpc.mjs" --name demo --persist ./demo.json --brief
mcporter --config ./demo.json call demo.read string=true --output json
```

Check the destination before running the command. There is no interactive confirmation. The saved entry includes the endpoint URL, command arguments, headers and environment values you supply. Keep secrets out of URL queries and command arguments. Use placeholders such as `--header 'Authorization=$env:MY_TOKEN'` to keep literal credentials out of the file. OAuth credentials can be cached independently of the server definition.

## OAuth Auto-Detection

`mcporter list` avoids interactive authorization. If a server challenges an anonymous request, run `mcporter auth <url>` with the same target options. When MCPorter detects OAuth and you supplied `--persist <path>`, it can also save `auth: "oauth"` with the definition.

If the system browser helper fails to start, MCPorter keeps the session open and prints a URL for manual authorization.

- Use `mcporter auth <url> --no-browser` for human-in-the-loop headless OAuth. Text mode writes only the authorization URL to stdout; `--json --no-browser` writes `authorizationUrl` plus `redirectUrl` as JSON. Keep that URL out of durable CI logs and support bundles. The `mcporter auth` process must keep running until the browser redirects to `redirectUrl`; process managers that capture stdout and then tear down the command can kill the local callback listener before tokens are saved. Use a persistent terminal, `tmux`, or a supervised background process such as `nohup` when completing OAuth outside an interactive shell.
- When opening the URL on a different machine, remember that loopback redirect URLs point at the browser machine unless an SSH tunnel forwards the callback port back to the mcporter process. Use `oauthRedirectUrl` when you need a predictable callback port. When a proxy forwards an HTTPS redirect to the machine running mcporter, set `oauthRedirectUrl` to the proxy URL and `oauthCallbackListen` to the local `host:port` it forwards to.
