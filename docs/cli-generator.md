---
summary: 'Behavior and architecture of mcporter generate-cli, including outputs, runtimes, regeneration, and policy boundaries.'
read_when:
  - 'Changing generate-cli behavior or bundler integrations'
---

# CLI Generator

`mcporter generate-cli` produces a standalone CLI for one MCP server. Tool schemas become subcommands and schema fields become positional arguments or flags. By default, the command writes `<server>.ts` in the working directory. Bundling is opt-in via `--bundle`; Rolldown handles Node.js output, while Bun’s native bundler handles Bun output. Use `--bundler` to override that choice.

## Notes

- For Node bundles, `.js` follows the nearest `package.json` at the output path. A project with `"type": "module"` gets ES modules. Other projects get CommonJS. Use `.mjs` or `.cjs` to choose explicitly when moving a bundle between projects.
- Generated CLIs use `commander` for argument parsing.
- Regenerate a CLI to refresh its plain help text. Whitespace in flag names becomes a hyphen. The underlying tool and argument names stay unchanged.
- Quick start shows the required flags with `value` placeholders. Replace each placeholder with a value of the type shown in the tool's help.
- MCP tool results with `isError: true` exit with status 1 in every output format while preserving the result on stdout. Successful calls exit with status 0.
- `--raw <json>` supplies the complete tool arguments. Schema properties named `raw`, `output`, `timeout`, or `help` get suffixed flags. For example, `--output-2 result.csv --output json` sends `result.csv` to the tool and prints the result as JSON. Existing scripts can still pass `--help=details` to a tool that previously exposed a `--help` argument. After regenerating a CLI, check the tool’s `--help` for the exact flag names.
- Background Bun and npm commands run without opening console windows on Windows.
- Default timeout for tool calls is 30 seconds, overridable via `--timeout` with a positive integer in milliseconds. Generated CLIs reject invalid timeouts and accept only `text`, `markdown`, `json`, or `raw` for `--output`.
- `--runtime node|bun` selects the generated runtime explicitly. When omitted, generation selects Bun if available, otherwise Node.js.
- Regenerate existing CLIs to pick up argument checks. A standalone `--help` or `-h` before `--` shows help even in a value position. Use `--query "- first item"` for ordinary text, `--query=--help` for a literal option and `--raw '{"query":""}'` to send an empty field.
- Generated CLI embeds the resolved server definition and always targets that snapshot (no external `--config` or `--server` overrides at runtime).
- For [`bearerTokenEnv`](config.md#bearer-tokens-from-the-environment), set the variable during tool discovery and again when running the generated CLI. The artifact stores the variable name and reads the current token at connection time. Regenerate older CLIs from the updated server configuration to pick up this behavior.
- Schema property names become long flags: `QueryText` becomes `--query-text`, repeated separators collapse, and names made only of separators use `--option`. Collisions receive numeric suffixes in schema order, skipping both existing flags and Commander storage keys. Use the generated help to find the assigned spelling; calls retain the original JSON property names.
- A schema flag such as `--no-cache` takes an explicit value and is not a negated Commander option. Nullable arrays keep their item types and enum choices.
- Boolean flags and comma-separated boolean arrays accept `true` or `false`; misspellings fail before calling the tool. JSON arrays preserve values permitted by nullable or mixed item schemas.
- Required parameters with schema defaults may be omitted, including defaults of `false`, `0`, and `""`; the proxy supplies them. Parameters without defaults still require explicit values.
- Tool names beginning with digits or containing dots remain callable in generated CLIs and typed clients; generated property access preserves their existing metadata names.
- Embedded schemas and proxy calls preserve literal JSON keys. Required arguments must be supplied as own properties; inherited JavaScript properties do not count. Schema caches retain exact tool names even when their loose aliases collide.

## Usage Examples

```bash
# Minimal: infer the name from the command URL and emit TypeScript (optionally bundle)
npx mcporter generate-cli \
  --command https://mcp.context7.com/mcp \
  --minify

# Provide explicit name/description and compile a Bun binary (requires Bun)
npx mcporter generate-cli \
  --name context7 \
  --command https://mcp.context7.com/mcp \
  --description "Context7 docs MCP" \
  --runtime bun \
  --compile

chmod +x context7
./context7
  # show the embedded help + tool list

# Shareable "one weird trick" for chrome-devtools (no config required)
npx mcporter generate-cli --command "npx -y chrome-devtools-mcp@latest"
```

- `--minify` shrinks the bundled output via the selected bundler (output defaults to `<server>.js`).
- `--bundle` without a path writes `<server>.js` next to the template: in the working directory, or beside `--output` when you set it. Combined with `--compile`, `--bundle` needs an explicit path.
- `--compile [path]` implies bundling and invokes `bun build --compile` to create the native executable (Bun only). When you omit the path, the compiled binary inherits the server name.
- Use `--server '{...}'` when you need advanced configuration (headers, env vars, stdio commands, OAuth metadata).
- Passing a config file selects its first server, accepts JSONC and the usual URL aliases, and resolves stdio working directories relative to that file.
- Omit `--name` to let mcporter infer it from the command URL (for example, `https://mcp.context7.com/mcp` becomes `context7`).
- When targeting an existing config entry, you can skip `--server` and pass the name as a positional argument:
  `npx mcporter generate-cli linear --bundle dist/linear.js`.
- When the MCP server is a stdio command, you can also skip `--command` by quoting the inline command as the first positional argument (e.g., `npx mcporter generate-cli "npx -y chrome-devtools-mcp@latest"`).
- Generated CLIs preserve `lifecycle: "keep-alive"` for embedded stdio servers. Schema discovery and runtime calls register immutable views with the single-user daemon, without writing generated configuration files. Default MCP client identity embeds the generating MCPorter version, so equivalent ordinary/generated invocations of that version reuse the same retained connection. Existing Chrome still requires the canonical global owner configuration; see [daemon ownership](daemon.md#existing-chrome-ownership).
- Narrow the CLI to a specific subset of tools with `--include-tools`:
  `npx mcporter generate-cli linear --include-tools issues_list,issues_create`.
- Hide debug or admin tools with `--exclude-tools`:
  `npx mcporter generate-cli linear --exclude-tools debug_tool,admin_reset`.

## Artifact Metadata & Regeneration

Generated help and artifact metadata identify the installed MCPorter version, even when you run the generator in a different package.

- Every generated artifact embeds its metadata (generator version, resolved server definition, invocation flags). A hidden `__mcporter_inspect` subcommand prints the payload without contacting the MCP server, so binaries remain self-describing even after being copied to another machine.
- `mcporter inspect-cli <artifact>` shells out to that embedded command and prints a human summary (pass `--json` for raw output). The summary includes a ready-to-run `generate-cli` command you can reuse directly. A path that does not exist (or is not on `PATH` for a bare name) fails with `CLI artifact not found: <artifact>`, and a directory or a file without execute permission with `CLI artifact is not executable: <artifact>`; `generate-cli --from <artifact>` reports the same.
- On Windows, inspection launches generated Node/Bun scripts with the interpreter named in their shebang; that interpreter must be on `PATH`. Native executables still run directly.
- `mcporter generate-cli --from <artifact>` replays the stored invocation against the latest mcporter build. `--server`, `--runtime`, `--timeout`, `--minify/--no-minify`, `--bundle`, `--compile`, `--output`, and `--dry-run` let you override specific pieces of the stored metadata when necessary.
- Because the metadata lives inside the artifact, any template, bundle, or compiled binary can be refreshed after a generator upgrade without juggling sidecar files.
- Metadata retains explicit lifecycle and daemon logging settings, including an `ephemeral` override for a normally persistent server.

## Policy boundary for generated CLIs

A generated CLI or typed client can be invoked independently of the MCP client
that originally configured the server. It therefore does not automatically
inherit that client's approval prompts, tool-call policies, or audit trail.

Use `--include-tools` to reduce the generated surface, but do not treat a static
tool list as dynamic authorization. Deployments that need per-call policy should
route the generated command through an external wrapper or policy gateway that:

1. normalizes the server, tool name, and arguments;
2. evaluates current policy and requests approval when required;
3. blocks the call or invokes the generated CLI; and
4. persists a redacted decision and result record.

Conceptual wrapper pseudocode (not a built-in mcporter API):

```ts
const operation = normalize({ server, tool, arguments });
let decision;
let outcome = 'evaluation_failed';
let result;
let failure;

try {
  decision = await gateway.evaluate(operation);

  if (decision.action === 'block') {
    outcome = 'blocked';
    failure = 'policy_block';
    throw new Error(decision.reason);
  }

  if (decision.action === 'approve' && !(await approvals.confirm(decision))) {
    outcome = 'approval_declined';
    failure = 'approval_declined';
    throw new Error('Approval declined');
  }

  try {
    result = await generatedCli.call(tool, arguments);
    outcome = 'succeeded';
    return result;
  } catch (error) {
    outcome = 'execution_failed';
    failure = classifyError(error);
    throw error;
  }
} catch (error) {
  failure ??= classifyError(error);
  throw error;
} finally {
  await audit.append(redact({ operation, decision, outcome, result, failure }));
}
```

The `finally` path records a redacted outcome for blocked requests, declined
approvals, policy-evaluation failures, execution failures, and successful calls.
The wrapper governs only calls routed through it. Direct execution of the
generated artifact bypasses that policy boundary.
