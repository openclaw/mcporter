---
summary: 'Search the web and fetch a page with Sofya over HTTP MCP.'
read_when:
  - 'Calling Sofya search or fetch with an API key'
---

# Sofya web search

Set `SOFYA_API_KEY` in your environment using a [Sofya API key](https://sofya.co/docs#mcp). The search and fetch calls below use that account’s credits. The [example configuration](https://github.com/openclaw/mcporter/blob/main/examples/sofya-search/mcporter.json) reads the key into the authorization header and disables editor imports.

Run these commands from the repository root. Inspect the schema first, then search for documentation and fetch a page by URL.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --config examples/sofya-search/mcporter.json list sofya --schema
node dist/cli.js --config examples/sofya-search/mcporter.json call sofya.search \
  --args '{"query":"Model Context Protocol official documentation","max_results":5}'
node dist/cli.js --config examples/sofya-search/mcporter.json call sofya.fetch \
  --args '{"urls":["https://modelcontextprotocol.io/"]}'
```
