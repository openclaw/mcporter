---
summary: 'Reference for mcporter call argument styles, CLI signatures, and structured output modes.'
read_when:
  - 'Working on call CLI UX or documenting invocation examples'
---

# Call Syntax Reference

`mcporter call` now understands two complementary styles:

| Style                      | Example                                                                 | Notes                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Flag-based (compatible)    | `mcporter call linear.create_comment --issue-id LNR-123 --body "Hi"`    | Use `--key value`, `--key=value`, `key=value`, `key:value`, or `key: value` pairs—ideal for shell scripts.                                |
| Function-call (expressive) | `mcporter call 'linear.create_comment(issueId: "LNR-123", body: "Hi")'` | Mirrors the pseudo-TypeScript signature shown by `mcporter list`; unlabeled values map to schema order.                                   |
| Structured output          | `mcporter call 'linear.create_comment(...)' --output json`              | Successful calls emit JSON bodies; failures emit `{ server, tool, issue }` envelopes so automation can react to auth/offline/http errors. |

Both forms share the same validation pipeline, so required parameters, enums, and formats behave identically.

`constructor` and `toString` are ordinary selector and argument names. Named `key=value`, JSON, and function-call arguments also preserve `__proto__`, including in nested objects. Schema-based flags and positional mapping still require fields available in the server metadata.

## Reading the CLI Signatures

`mcporter list <server>` prints each tool as a compact TypeScript declaration:

```ts
/**
 * Create a comment on a specific Linear issue.
 * @param issueId The issue ID
 * @param body The content of the comment as Markdown
 * @param parentId? A parent comment ID to reply to
 */
function create_comment(issueId: string, body: string, parentId?: string): Comment;
// optional (3): notifySubscribers, labelIds, mentionIds, ...
```

Key details:

- Doc blocks use `@param` lines so every parameter description (even optional ones) stays in view.
- Required parameters appear without `?`; optional parameters use `?` and inherit enum literals (e.g. `"json" | "markdown"`).
- Known format hints are appended inline: `dueDate?: string /* ISO 8601 */` (we suppress the hint when the description already calls it out).
- When a tool exposes more than two optional parameters (or has ≥4 required parameters), the default output hides the extras and replaces them with an inline summary like `// optional (8): limit, before, after, orderBy, projectId, ...`.
- Run `mcporter list <server> --all-parameters` whenever you want the full signature; the footer repeats `Optional parameters hidden; run with --all-parameters to view all fields.` any time truncation occurs.
- Return types come from each tool’s output schema, so you’ll see concrete names when providers include `title` metadata (e.g. `DocumentConnection`). When no schema is advertised we omit the `: Type` suffix entirely instead of showing `unknown`.
- Each server concludes with a short `Examples:` block that mirrors the preferred function-call syntax.
- Run `mcporter list <server> --brief` (or `--signatures`) when you only want the compact signatures and optional summaries without doc blocks or examples.

## Function-Call Syntax Details

- **Named arguments preferred**: `issueId: "123"` keeps calls self-documenting. When labels are omitted, mcporter falls back to positional order defined by the tool schema.
- **Optional positional fallback**: omit labels when calling `mcporter 'context7.resolve-library-id("React hooks docs", "react")'`—arguments map to the schema order after any explicitly named parameters.
- **Literals supported**: strings, numbers, booleans, `null`, arrays, and nested objects. For strings containing spaces or commas, wrap the entire call in single quotes to keep the shell happy.
- **Error feedback**: invalid keys, unsupported expressions, or parser failures bubble up with actionable messages (`Unsupported argument expression: Identifier`, `Unable to parse call expression: …`).
- **Server selection**: You can embed the server in the expression (`linear.create_comment(...)`) or pass it separately (`--server linear create_comment(...)`).
- `list` and generated help quote each call expression for POSIX shells. A trailing `...` marks omitted arguments. Fill them in before running the example.

## HTTP Selectors & Ad-hoc URLs

- You can skip `--server` entirely by pasting the MCP endpoint + tool name directly: `mcporter call 'https://www.shadcn.io/api/mcp.getComponent(component: "vortex")'`.
- Mcporter strips the `.tool` suffix to derive the base server URL, reuses any configured definition that already points at that endpoint, and only registers a new ad-hoc server when necessary (`--allow-http` still guards plain HTTP URLs).
- Function-call arguments continue to work in this form; if you omit parentheses you can still append `key=value` pairs (`https://.../mcp.getComponent component=vortex`).
- This is especially handy for copy/pasting tool listings or experimenting with anonymous HTTP MCP servers—you get the same parsing, auto-correction, and logging pipeline as the regular `server.tool` syntax.
- Protocols are optional; bare domains such as `shadcn.io/api/mcp.getComponents` automatically assume `https://`. If you really need plain HTTP, spell out `http://` and pass `--allow-http`.
- Hostname comparisons ignore a leading `www.` so `https://shadcn.io/api/mcp` and `https://www.shadcn.io/api/mcp` resolve to the same configured server when possible.

## Tips

- Use `--args '{ "issueId": "LNR-123" }'`, `--params '{ "issueId": "LNR-123" }'`, `--json '{ "issueId": "LNR-123" }'`, or `--json -` if you already have JSON payloads.
- The new syntax respects all existing features (timeouts, `--output`, auto-correction).
- Required fields show by default; pass `--all-parameters` when you want the full parameter list (or `--schema` for raw JSON schemas).
- When in doubt, run `mcporter list <server>` to see the current signature and sample invocation.

## Flag-Based Syntax Details

- `--key value`, `--key=value`, `key=value`, `key:value`, `key: value`, and `key:=value` all map to the same named-argument handling, so you can type whichever feels most natural for your shell. Long flag keys convert kebab-case to camelCase (`--save-to-drafts true` becomes `saveToDrafts: true`). The `:=` form is accepted as a compatibility alias for `=`.
- The first separator starts the value; later `=` and `:` characters stay intact. For example, `'query:https://example.com/?a=b&c=d'` passes the complete URL as `query`. Quote values containing shell metacharacters.
- By default, arguments keep the same validation pipeline as the function-call syntax—enums, numbers, and booleans are coerced automatically, and missing required fields raise errors.
- `--args -`, `--params -`, and `--json -` read a JSON object from stdin, with or without a leading UTF-8 byte order mark.
- Replacing a flag also replaces its coercion hints. For example, `--tags=blue --raw-strings --tags=red` passes the string `red`, even when the tool declares an array. A later `--key`, `--args`, `--params`, or `--json` likewise replaces that key from a function-call expression. The value after a split `server:` or `tool:` alias is not that boundary, so a flag before the function call still loses to the expression.
- Named flag-style values can read exact UTF-8 text from a file with `key=@path` or `--key @path`. Paths resolve from the current working directory, file contents remain strings without coercion, and `key=@@literal` produces the literal value `@literal`. Function-call strings such as `body: "@literal"` remain literal.
- Bare string values supplied via long flags wrap into one-item arrays when the tool schema declares that field as an array. Unresolved references and unconstrained schema branches preserve parsed values when their type cannot be ruled out; a possible string branch prevents automatic array wrapping.
- Numeric-looking `key=value` arguments are restored to their original string spelling when the tool schema declares that parameter as a string, which keeps timestamp-like IDs such as Slack `thread_ts=1234567890.123456` intact. Boolean, `null`/`none`, and JSON-looking values are restored the same way when the schema allows a string but not the coerced type, so `mode=none` reaches a string enum as `"none"`.
- `--raw-strings` disables numeric coercion for flag-style and positional values so IDs/codes stay literal strings (`code=12345` stays `"12345"`).
- Numeric coercion accepts finite JSON numbers; `Infinity` and `-Infinity` remain literal strings.
- Numeric JSON decoding rejects unsafe integers and decimal values that would change on serialization. Keep large identifiers as strings; see [numeric precision](known-issues.md#large-numeric-identifiers-in-json-results). Unsupported bare numeric or JSON-looking values are preserved verbatim when the schema declares a string; values already treated as literal strings also stay strings with unconstrained schemas. Numeric and JSON coercion never silently rounds them. Use `--raw-strings` for numeric text or `--no-coerce` for literal JSON text.
- `--no-coerce` disables all coercion for flag-style and positional values (`true`, `null`, and JSON-like values remain strings).
- Use `--` for empty or whitespace-only positional values. A separate `key:` requires a following value. For named data, use `text=` or `--args '{"text":""}'` to send an empty string. String values keep their leading and trailing whitespace (`text='  indented'` sends `"  indented"`). Literal detection ignores that whitespace, so `count=' 42 '` is still a number unless coercion is disabled. In a single `'key: value'` token, the whitespace after the colon is a separator, so `'issueId: LNR-123'` sends `"LNR-123"`.
- Long tool flags are checked against the selected tool schema before dispatch; undeclared flags fail with guidance to use `key=value` or `--args`. Insert `--` before literal positional values that start with `--`.
- Empty strings and option-like values after the separator retain their positions: `mcporter call fixture.echo -- "" --output` sends both literal values without changing output formatting or server options.
- With `--stdio` or `--http-url` and an explicit `--tool`, a bare name such as `-x` can still name the server. Use `--tool echo -- -x` to send it to the tool. Negative numbers and text containing spaces work as separate tool arguments without the separator.
- Ad-hoc `--stdio` and `--http-url` calls accept a server name before the tool name. Use `--tool search -- hello` to send a single word as positional data without ambiguity.
- `--save-images <dir>` keeps stdout formatting untouched while writing image content blocks to disk when a tool response includes `type: "image"` entries.
- Use `tool=value`/`tool:value` and `server=value` after a selector to override its tool or server. For example, `call demo.foo.bar server=other` calls `foo.bar` on `other`. A leading `server=other` works like `--server other` and takes the next tool name literally, including any dots.
