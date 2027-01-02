---
summary: 'Check a nullable tool result across four local calls with one TypeScript runtime.'
read_when:
  - 'Passing an array of objects through the CLI and verifying structured output in a script'
---

# Can a third worker meet the deadline?

Three CSV exports arrive five seconds apart. Each takes 15 seconds. With two workers, the third export waits five seconds and finishes exactly 20 seconds after it arrived. What happens if the deadline drops by one millisecond?

Use Primitive Worker Planner over stdio to replay those timings. The example needs no API key, model or queue. It starts no export.

## Check one result from the CLI

Use a trusted MCPorter checkout, the pnpm version in `package.json`, npm 11 and Node 24.24+ on 24.x or 26.15.1+ on 26.x. Work from the repository root in a fresh shell without secrets. The child process inherits environment variables.

Review [First Worker 0.100.0](https://www.npmjs.com/package/@primitivesystemsdev/first-worker/v/0.100.0?activeTab=code) before running these commands. The last command can download and run it. Keep the same shell for the rest of the example so `npx` uses the same project-local cache.

```sh
pnpm install --frozen-lockfile
pnpm build
export npm_config_cache="$PWD/tmp/worker-planner-npm"
npx --workspaces=false --ignore-scripts @primitivesystemsdev/first-worker@0.100.0 --help
```

The [configuration](https://github.com/openclaw/mcporter/blob/main/examples/worker-planner/mcporter.json) uses `npx --offline --no`, disables editor imports and allows one tool. Check its schema first.

```sh
node dist/cli.js --config examples/worker-planner/mcporter.json list worker_planner --schema
```

Stop on an error or if the tool list differs from `compare_worker_counts`. On `ENOTCACHED`, check the cache path and the preview command above. Keep the offline flags in place.

```sh
node dist/cli.js --config examples/worker-planner/mcporter.json call worker_planner.compare_worker_counts \
  --output json --args '{
    "source": "timings", "deadlineMs": 19999, "maxWorkers": 2,
    "jobs": [
      {"arrivalMs": 0, "runMs": 15000},
      {"arrivalMs": 5000, "runMs": 15000},
      {"arrivalMs": 10000, "runMs": 15000}
    ]
  }'
```

Expect `firstOnTimeSlots: null` and `lateEvenWithoutWaiting: 0`. Neither one nor two workers can meet every deadline. Each export fits on its own, so a third worker could help.

## Check four cases in TypeScript

The [script](https://github.com/openclaw/mcporter/blob/main/examples/worker-planner/check-deadlines.ts) reuses a server proxy, checks for tool errors, asserts selected fields from `result.structuredContent()` and prints `result.text()` for people to read. The runtime closes even if an assertion fails.

```sh
pnpm exec tsx examples/worker-planner/check-deadlines.ts
```

| Deadline (ms) | Workers tested | Fewest that suffice | Late without waiting |
| ------------- | -------------- | ------------------- | -------------------- |
| 20,000        | 1–2            | 2                   | 0                    |
| 19,999        | 1–2            | `null`              | 0                    |
| 19,999        | 1–3            | 3                   | 0                    |
| 14,999        | 1–3            | `null`              | 3                    |

The last `null` has a different cause. All three exports take longer than the deadline even with no wait. Adding workers cannot fix that. This replay assumes equal speeds and excludes startup, retries and contention.
