---
summary: 'Inspect Health Vietnam tools and call a calculator with nested JSON arguments.'
read_when:
  - 'Trying an HTTP MCP server with nested object arguments and no API key'
---

# Health Vietnam

[Health Vietnam](https://github.com/healthvietnam/healthvietnam.com) offers public reference tools over HTTP MCP. The [example configuration](https://github.com/openclaw/mcporter/blob/main/examples/health-vietnam/mcporter.json) disables editor imports and requires no API key.

Use synthetic values only. The service receives your arguments. Keep patient data private and treat the calculator output as a demonstration.

From the repository root, inspect the schema, list topics in English and pass a nested `inputs` object to the calculator. Run the commands separately. If the service returns HTTP 429, wait for the indicated retry interval before the next call.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --config examples/health-vietnam/mcporter.json list health-vietnam --schema
node dist/cli.js --config examples/health-vietnam/mcporter.json call health-vietnam.list_health_topics --args '{"lang":"en"}'
node dist/cli.js --config examples/health-vietnam/mcporter.json call health-vietnam.calculate_health_metric \
  --args '{"tool":"bmi","inputs":{"sex":"female","age":32,"heightCm":165,"weightKg":60,"activityFactor":1.375},"lang":"en"}'
```
