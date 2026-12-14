---
summary: 'Living list of mcporter limitations, hosted MCP quirks, and upstream gaps.'
read_when:
  - 'Triaging a bug that might already be documented'
---

# Known Issues

This file tracks limitations that users regularly run into. Most of these require upstream cooperation or larger refactors—feel free to reference this when triaging bugs.

## Hosted OAuth servers (Supabase, GitHub MCP, etc.)

- Supabase’s hosted MCP server accepts Supabase-specific scopes (`projects:read`, `database:write`, etc.) rather than the historical `mcp:tools` default. When a provider does not publish usable scope metadata, set the required scopes explicitly with the server definition’s `oauthScope` field. Other workarounds:
  - Use Supabase’s supported clients (Cursor, Windsurf).
  - Self-host their MCP server and configure PAT headers / custom OAuth.
  - Ask Supabase to accept the MCP scope or publish their scope list.
- GitHub’s MCP endpoint (`https://api.githubcopilot.com/mcp/`) returns “does not support dynamic client registration” when mcporter attempts to connect. Copilot’s backend expects pre-registered client credentials. Configure `oauthClientId`/`oauthClientSecretEnv` only if the provider gives you a usable OAuth app; otherwise use their supported client or token/header workaround.
- Some hosted servers reject dynamic client registration before returning any authorization URL. mcporter now fails those flows immediately instead of waiting for a browser callback that cannot arrive. If the provider supports a pre-registered OAuth app, configure `oauthClientId`, `oauthClientSecretEnv`, and the required `oauthTokenEndpointAuthMethod`; otherwise use the provider's supported client or token/header workaround.
- `mcporter auth <server> --no-browser` still starts a loopback callback server and must stay alive until the browser redirects back. Process managers that run commands in short-lived process groups can print the authorization URL and then reap the process tree, leaving no listener on the callback port and no saved tokens. Run headless OAuth from a persistent terminal, `tmux`, or `nohup`/a supervisor, and use a configured `oauthRedirectUrl` or loopback tunnel when the browser runs elsewhere.

## Output schemas missing/buggy on many servers

- The MCP spec allows servers to omit `outputSchema`. In practice, many hosted MCPs return empty or inconsistent schemas, so features that rely on return types (TypeScript signatures, generated CLIs, `createServerProxy` return helpers) may degrade to `unknown`.
- Workarounds: inspect the server’s README / manual docs for output details, or wrap the tool via `createServerProxy` and handle the raw envelope manually.
- Potential improvement: allow user-provided schema overrides (e.g., `mcporter config patch`, CLI flag to load schema JSON) so we can fill gaps on a per-tool basis.

## Large numeric identifiers in JSON results

MCPorter reports `Unsupported numeric precision` instead of returning rounded
JSON numbers. Integers must be within the JavaScript safe-integer range
(`-9007199254740991` through `9007199254740991`). Other numbers must be finite
and preserve their decimal value when converted to a JavaScript number and
serialized again. Equivalent spellings such as `1.2300` and `1.23` are accepted;
excess fractional precision, overflow and underflow are rejected.

Keep-alive calls require a daemon that advertises these precision checks. After
an upgrade, drain active calls and run `mcporter daemon stop` before retrying if
the running daemon predates this capability. MCPorter refuses to route tool
calls through that older daemon and does not automatically replace it.

The same decoder runs before MCP schema validation over stdio, Streamable HTTP
(JSON and SSE), and legacy SSE, including schema numbers. It also applies to
explicit JSON CLI arguments, generated CLI numeric/JSON flags, replay files and
the result wrapper's `.json()` helper. It never changes a numeric token into a
string to satisfy an output schema. Already-constructed JavaScript API arguments
are rejected when they contain nonfinite or unsafe-integer numbers; digits lost
before the API call cannot be recovered.

The `.json()` helper still decodes legacy string-valued structured content that
contains an encoded object or array. Scalar strings, including numeric IDs,
remain strings.

Opaque text stays text: `--output raw` and `.text()` preserve JSON-looking strings
in `content[].text`; interpreting those strings as JSON enforces the same numeric
contract. Structured numeric responses outside the range fail even in raw mode.

Servers should return identifiers as JSON strings, and callers should keep those
strings intact. For example, return `"730027840032501799"`, not the numeric token
`730027840032501799`. Unsafe numeric CLI literals retain their original text only
when the declared parameter permits strings; numeric and JSON parameters reject
them instead of wrapping or rounding them. Use `--raw-strings` or explicit quoted
JSON for identifier parameters. See
[#515](https://github.com/openclaw/mcporter/issues/515).

## Next Steps

- For apps with fewer permissions than a provider advertises, configure `oauthRequestedScope` or `config add --oauth-requested-scope` to control authorization consent; see [requested OAuth scopes](config.md#requested-oauth-scopes).
- Keep lobbying providers for spec-compliant OAuth behavior.
- Consider adding schema override hooks or auto-caching schema snapshots per tool.

If you run into other recurring pain points, append them here so we can prioritize fixes.
