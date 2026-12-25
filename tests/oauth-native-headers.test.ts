import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRuntime } from '../src/runtime.js';
import { createIsolatedTestHome, type IsolatedTestHome } from './helpers/isolated-test-home.js';
import { startOAuthFixture } from './helpers/oauth-fixture.js';

let isolated: IsolatedTestHome;
beforeEach(async () => {
  isolated = await createIsolatedTestHome('oauth-native-headers');
});
afterEach(async () => {
  await isolated.cleanup();
});

const NATIVE_ACCEPT = {
  headers: undefined,
  httpHeaders: { Accept: 'application/vnd.docs+json;profile="east,application/json,west"' },
};
// Config loading adds this value to every HTTP server without an Accept of its own.
const DEFAULT_ACCEPT = { headers: { accept: 'application/json, text/event-stream' }, httpHeaders: undefined };

it.each([
  { separateIssuer: true, ...NATIVE_ACCEPT },
  { separateIssuer: false, ...NATIVE_ACCEPT },
  { separateIssuer: false, ...DEFAULT_ACCEPT },
  { omitResourceMetadata: true, ...DEFAULT_ACCEPT },
])('sends native headers only with MCP requests (%o)', async ({ headers, httpHeaders, ...options }) => {
  const fixture = await startOAuthFixture({ acceptAuthenticatedMcp: true, ...options });
  const runtime = await createRuntime({
    servers: [
      {
        name: 'fixture',
        command: { kind: 'http', url: new URL(fixture.serverUrl), headers },
        auth: 'oauth',
        httpHeaders: { 'X-Region': 'eu', 'Content-Type': 'application/json', ...httpHeaders },
        envHttpHeaders: { 'X-Api-Key': 'FIXTURE_KEY' },
        env: { FIXTURE_KEY: 'synthetic-key' },
      },
    ],
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  try {
    await runtime.listTools('fixture', {
      oauthSessionOptions: {
        suppressBrowserLaunch: true,
        onAuthorizationUrl: ({ authorizationUrl }) => {
          const { searchParams } = new URL(authorizationUrl);
          const callback = new URL(searchParams.get('redirect_uri')!);
          callback.searchParams.set('code', 'synthetic-code');
          callback.searchParams.set('state', searchParams.get('state')!);
          void fetch(callback).then((response) => response.text());
        },
      },
    });
  } finally {
    await runtime.close();
    await fixture.close();
  }

  const mcp = fixture.requests.filter(({ path }) => path === '/mcp');
  expect(mcp.length).toBeGreaterThan(1);
  for (const request of mcp) {
    expect(request.headers).toMatchObject({ 'x-region': 'eu', 'x-api-key': 'synthetic-key' });
    expect(request.headers.accept).toContain('text/event-stream');
    expect(request.headers.accept).toContain(httpHeaders?.Accept ?? 'application/json');
  }
  if (httpHeaders) expect(mcp[0]?.headers.accept).toBe(`${httpHeaders.Accept}, application/json, text/event-stream`);
  const oauth = fixture.requests.filter(({ path }) => path !== '/mcp');
  expect(oauth.map(({ path }) => path)).toEqual(expect.arrayContaining(['/register', '/token']));
  for (const request of oauth) {
    expect(request.headers).not.toHaveProperty('x-region');
    expect(request.headers).not.toHaveProperty('x-api-key');
  }
});
