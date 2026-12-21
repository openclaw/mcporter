---
summary: 'Run the TypeScript CLI or its compiled entry point from a checkout.'
read_when:
  - 'Setting up a local development loop for this repo'
---

# Run MCPorter locally

Use Node 24 or 26 and the pnpm version pinned in `package.json`. From the repository root, install dependencies and check the CLI without building.

```sh
pnpm install --frozen-lockfile
pnpm run mcporter --help
pnpm run mcporter:list --help
pnpm run mcporter:call --help
```

These are repository scripts. In a project that depends on `mcporter`, use `pnpm exec mcporter` to run the installed binary.

## Compare source and built output

This example runs the same read-only tool from both entry points. It uses a local fixture and disables editor imports. The string identifier should keep all its digits.

```sh
config=$(mktemp "./mcporter-local.XXXXXX")
printf '%s\n' '{"imports":[],"mcpServers":{"demo":{"command":"node","args":["tests/fixtures/precision-rpc.mjs"]}}}' > "$config"
pnpm exec tsx src/cli.ts --root "$PWD" --config "$config" call demo.read string=true --output json
pnpm build
node dist/cli.js --root "$PWD" --config "$config" call demo.read string=true --output json
rm "$config"
```

## Debugging

- `MCPORTER_DEBUG_HANG=1` dumps active handles around shutdown. See [hang diagnostics](hang-debug.md).
- `MCPORTER_NO_FORCE_EXIT=1` lets Node exit naturally after cleanup. `MCPORTER_FORCE_EXIT=1` overrides it.
- `MCPORTER_STDIO_LOGS=1` shows buffered stderr from stdio servers.
