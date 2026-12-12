#!/usr/bin/env tsx

/**
 * Example: connect to the hosted Floo MCP server with a Floo API key
 * and list the organizations the key can access via the `list_orgs` tool.
 *
 * Set FLOO_KEY to your Floo API key before running:
 *   FLOO_KEY=... pnpm exec tsx examples/floo/list-orgs.ts
 */

import { createRuntime, createServerProxy, type CallResult } from '../../src/index.js';

async function main(): Promise<void> {
  const apiKey = process.env.FLOO_KEY;
  if (!apiKey) {
    throw new Error('Set FLOO_KEY to your Floo API key (or use OAuth via config/mcporter.json auth).');
  }
  const flooDefinition = {
    name: 'floo',
    description: 'Floo - build and run production web apps with your agent',
    command: {
      kind: 'http' as const,
      url: new URL('https://api.getfloo.com/mcp'),
      headers: { Authorization: `Bearer ${apiKey}` },
    },
  };
  // The same server is also registered in examples/floo/mcporter.json for CLI use.

  const mcpRuntime = await createRuntime({ servers: [flooDefinition] });
  try {
    const floo = createServerProxy(mcpRuntime, 'floo') as Record<string, unknown>;
    const listOrgs = floo.listOrgs as (args: unknown) => Promise<CallResult>;

    const orgs: CallResult = await listOrgs({});
    console.log(orgs.text() ?? JSON.stringify(orgs.json(), null, 2));
  } finally {
    await mcpRuntime.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
