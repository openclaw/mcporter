---
summary: 'List Floo organizations from the CLI and TypeScript using one HTTP MCP configuration.'
read_when:
  - 'Using a hosted MCP server with a bearer token from both scripts and the CLI'
---

# List Floo organizations

Set `FLOO_KEY` in your environment using your [Floo API key](https://getfloo.com/docs/guides/mcp). Keep the key out of the [example configuration](https://github.com/openclaw/mcporter/blob/main/examples/floo/mcporter.json). The HTTP transport reads it when making a request. The empty `imports` array keeps editor servers out of the example.

From the repository root, inspect the available tools and list the organizations your key can access.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --config examples/floo/mcporter.json list floo --schema
node dist/cli.js --config examples/floo/mcporter.json call floo.list_orgs
```

The [TypeScript example](https://github.com/openclaw/mcporter/blob/main/examples/floo/list-orgs.ts) loads the same configuration, calls `list_orgs` through a server proxy and closes the connection.

```sh
pnpm exec tsx examples/floo/list-orgs.ts
```
