---
summary: 'Build and run production web apps on Floo through an isolated HTTP MCP configuration.'
read_when:
  - 'Deploying or managing a web app with an agent through MCP'
---

# Floo app hosting

[Floo](https://getfloo.com/docs/guides/mcp) lets you build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP. Its server exposes 40 tools (including `list_orgs`, `list_apps`, `create_app`, `plan_deploy`, `get_logs` and `set_env_var`) over Streamable HTTP. Unlike the keyless examples, it needs a Floo API key: get one from Floo and export it as `FLOO_KEY`. The server also supports OAuth; this example uses the API key.

The [example configuration](https://github.com/openclaw/mcporter/blob/main/examples/floo/mcporter.json) registers a `floo` server that reads the key from the environment and disables editor imports. Passing it explicitly with `--config` keeps these commands separate from your project and user configuration. If the variable is unset, `list` shows the tools as unavailable.

## Run from a checkout

Use Node 24 or 26 and the pnpm version declared in `package.json`. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
export FLOO_KEY=<your Floo API key>
node dist/cli.js --config examples/floo/mcporter.json list floo --schema
```

List the organizations your key can access:

```sh
node dist/cli.js --config examples/floo/mcporter.json call floo.list_orgs
```

`list floo --schema` shows the current tool list and arguments, so inspect it before extending the calls, and add `--output json` when processing results in a script.

A small TypeScript demo in the same folder calls `list_orgs` through `createRuntime` and `createServerProxy` instead of the CLI:

```sh
FLOO_KEY=<your Floo API key> pnpm exec tsx examples/floo/list-orgs.ts
```

## Use your own configuration

Copy the `floo` server entry into your existing `mcpServers` map and keep your existing `imports` setting. mcporter resolves `${FLOO_KEY}` when the transport runs and stops with the variable name if it is unset.

Floo offers a 7-day free trial.
