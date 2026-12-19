---
summary: 'Run Sofya web search and page fetching through an isolated HTTP MCP configuration with an API key.'
read_when:
  - 'Trying web search or page fetching with a Sofya API key'
---

# Sofya web search

[Sofya MCP](https://sofya.co/docs#mcp) provides `search` and `fetch` over Streamable HTTP. Unlike the keyless examples, it needs an API key: create one in the [Sofya dashboard](https://sofya.co/dashboard) and export it as `SOFYA_API_KEY`. Each call uses that account's credits.

The [example configuration](https://github.com/openclaw/mcporter/blob/main/examples/sofya-search/mcporter.json) registers a `sofya` server that reads the key from the environment and disables editor imports. Passing it explicitly with `--config` keeps these commands separate from your project and user configuration. If the variable is unset, `list` shows the tools as unavailable.

## Run from a checkout

Use Node 24 or 26 and the pnpm version declared in `package.json`. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
export SOFYA_API_KEY=...
node dist/cli.js --config examples/sofya-search/mcporter.json list sofya --schema
```

Search for sources, then fetch a page for more detail:

```sh
node dist/cli.js --config examples/sofya-search/mcporter.json call sofya.search \
  --args '{"query":"Model Context Protocol official documentation","max_results":5}'

node dist/cli.js --config examples/sofya-search/mcporter.json call sofya.fetch \
  --args '{"urls":["https://modelcontextprotocol.io/"]}'
```

Both tools return JSON. Search results carry a title, URL and text snippet each; fetch returns each page as markdown in `content`. Use `list sofya --schema` to inspect current tool arguments, such as `freshness` and `include_domains`, before extending the calls.

## Use your own configuration

Copy the `sofya` server entry into your existing `mcpServers` map and keep your existing `imports` setting. mcporter resolves `${SOFYA_API_KEY}` when the transport runs and stops with the variable name if it is unset.
