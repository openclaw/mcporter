---
summary: 'Choose the Global or China Mainland Kling AI MCP endpoint and discover tools over OAuth.'
read_when:
  - 'Connecting a Kling AI account to mcporter over Streamable HTTP and OAuth'
---

# Kling AI

Kling AI hosts two regional MCP endpoints over Streamable HTTP using OAuth 2.1 with PKCE (no static API key). Accounts and credits are region-scoped, so use the endpoint that matches where your account signs in:

| Account region | Sign-in domain | MCP endpoint                     | Setup guide                                                    |
| -------------- | -------------- | -------------------------------- | -------------------------------------------------------------- |
| Global         | `kling.ai`     | `https://kling.ai/mcp/plugin`    | [kling.ai/app/mcp/guide](https://kling.ai/app/mcp/guide)       |
| China Mainland | `klingai.com`  | `https://klingai.com/mcp/plugin` | [klingai.com/app/mcp/guide](https://klingai.com/app/mcp/guide) |

## Sign in and list tools

`mcporter list` does not trigger an interactive login on its own. Authenticate once with `mcporter auth`, then pass the same URL to `mcporter list --brief`. See [OAuth auto-detection](adhoc.md#oauth-auto-detection) for headless (`--no-browser`), loopback port-forwarding, and callback options.

For a Global (`kling.ai`) account:

```sh
npx mcporter auth https://kling.ai/mcp/plugin
npx mcporter list https://kling.ai/mcp/plugin --brief
```

For a China Mainland (`klingai.com`) account:

```sh
npx mcporter auth https://klingai.com/mcp/plugin
npx mcporter list https://klingai.com/mcp/plugin --brief
```

After completing the browser prompt, `list --brief` prints compact signatures for the server's 20 tools (read-only account/credit status, elements, uploads, task polling, and media generation) without spending credits. Inspect a tool with `--schema` before running generation calls that consume account credits.

## Use a saved configuration

The [example configuration](https://github.com/openclaw/mcporter/blob/main/examples/kling-ai/mcporter.json) registers `kling-ai` (Global) and `kling-ai-cn` (China Mainland) with `"auth": "oauth"` and disables editor imports (`"imports": []`).

```sh
npx mcporter --config examples/kling-ai/mcporter.json auth kling-ai
npx mcporter --config examples/kling-ai/mcporter.json list kling-ai --brief
```

Replace `kling-ai` with `kling-ai-cn` when authenticating a China Mainland account, or copy only your region's server entry into your own `mcpServers` map and keep your existing `imports` setting.
