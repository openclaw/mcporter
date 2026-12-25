---
summary: 'Find image, video, music and speech models and price a request through MartLLM without an API key.'
read_when:
  - 'Checking a media generation request and its price before an agent spends anything'
---

# MartLLM media models

[MartLLM](https://martllm.com/docs/mcp?ref=agent:mcporter) sells image, video, music, speech and chat models through one API. Its public MCP server at `https://api.martllm.com/mcp/public` needs no API key and has three read-only tools: `list_models`, `get_model` and `quote`. Nothing it does makes anything or charges anyone. The [example configuration](https://github.com/openclaw/mcporter/blob/main/examples/martllm/mcporter.json) registers a `martllm` server and disables editor imports.

From the repository root, inspect the schema, find a video model, read the options its requests take, then price one request:

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --config examples/martllm/mcporter.json list martllm --schema
node dist/cli.js --config examples/martllm/mcporter.json call martllm.list_models --args '{"type":"video","search":"veo","limit":3}'
node dist/cli.js --config examples/martllm/mcporter.json call martllm.get_model --args '{"model":"google/veo-3.1-fast"}'
node dist/cli.js --config examples/martllm/mcporter.json call martllm.quote \
  --args '{"model":"google/veo-3.1-fast","prompt":"A paper boat drifting down a rainy street","duration_seconds":8,"resolution":"720p","max_cost":2}'
```

`quote` answers `valid` and `available`, the price in `cost_usd`, the `corrected_request` to send, and `within_max_cost` when you pass `max_cost`. `get_model` returns a JSON Schema of the request options as `parameters`. Add `--output json` when a script reads the result.

## Make things with a key

Generating images, videos, music and speech uses the signed-in server at `https://api.martllm.com/mcp`, which lists its tools without a key but answers tool calls only with one. Create a key on the [keys page](https://martllm.com/dashboard/keys), set `MARTLLM_API_KEY` in your environment and keep it out of the configuration file:

```json
{
  "mcpServers": {
    "martllm": {
      "baseUrl": "https://api.martllm.com/mcp",
      "headers": { "Authorization": "Bearer ${MARTLLM_API_KEY}" }
    }
  },
  "imports": []
}
```

These calls spend from the account's prepaid balance. Run `quote` first and send its `max_cost` with the request: MartLLM refuses a request that could cost more than its `max_cost` before any charge (`400 max_cost_too_low`), and a failed request is not billed (both in MartLLM's published [llms.txt](https://martllm.com/llms.txt)). A wrong key fails at `initialize` with HTTP 401, so no tools are listed.
