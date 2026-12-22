import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadServerDefinitions } from '../src/config.js';
import { buildOAuthPersistence } from '../src/oauth-persistence.js';
import { ensureDistBuilt } from './helpers/dist.js';
import { createIsolatedTestHome, type IsolatedTestHome } from './helpers/isolated-test-home.js';
import { startOAuthFixture } from './helpers/oauth-fixture.js';

const cliEntry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
let isolated: IsolatedTestHome;
beforeEach(async () => {
  isolated = await createIsolatedTestHome('oauth-forwarded');
});
afterEach(async () => {
  await isolated.cleanup();
});

it.each([
  { callbackPath: '/', matchingState: true },
  { callbackPath: '/forwarded/callback', matchingState: true },
  { callbackPath: '/', matchingState: false },
])(
  'authenticates through $callbackPath with matchingState=$matchingState',
  async ({ callbackPath, matchingState }) => {
    await ensureDistBuilt(cliEntry);
    const fixture = await startOAuthFixture({ acceptAuthenticatedMcp: true });
    const reservation = http.createServer();
    await listen(reservation);
    const callbackPort = (reservation.address() as AddressInfo).port;

    // The public redirect and the local listener have different authorities.
    const proxy = http.createServer((request, response) => {
      const forwarded = http.request(
        { hostname: '127.0.0.1', port: callbackPort, path: request.url, method: request.method },
        (upstream) => {
          response.writeHead(upstream.statusCode ?? 502, upstream.headers);
          upstream.pipe(response);
        }
      );
      forwarded.on('error', () => response.writeHead(502).end());
      request.pipe(forwarded);
    });
    try {
      // Keep the proxy from claiming the callback port before the CLI binds it.
      await listen(proxy);
    } finally {
      await close(reservation);
    }
    const redirectUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}${callbackPath}`;
    const configPath = path.join(isolated.homeDir, 'mcporter.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        imports: [],
        mcpServers: {
          forwarded: {
            baseUrl: fixture.serverUrl,
            auth: 'oauth',
            oauthRedirectUrl: redirectUrl,
            oauthCallbackListen: `127.0.0.1:${callbackPort}`,
          },
        },
      })
    );
    const child = spawn(
      process.execPath,
      [cliEntry, '--config', configPath, 'auth', 'forwarded', '--json', '--no-browser'],
      {
        cwd: isolated.homeDir,
        env: { ...process.env, MCPORTER_OAUTH_TIMEOUT_MS: '10000' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 15000);
    let stdout = '';
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    const authorization = new Promise<{ authorizationUrl: string; redirectUrl: string }>((resolve, reject) => {
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        try {
          const parsed = JSON.parse(stdout) as { authorizationUrl?: string; redirectUrl?: string };
          if (parsed.authorizationUrl && parsed.redirectUrl) {
            resolve({ authorizationUrl: parsed.authorizationUrl, redirectUrl: parsed.redirectUrl });
          }
        } catch {
          /* Wait for the complete JSON envelope. */
        }
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`Auth exited before its URL: ${stderr}\n${stdout}`)));
    });
    try {
      const output = await authorization;
      const url = new URL(output.authorizationUrl);
      expect(output.redirectUrl).toBe(redirectUrl);
      expect(url.searchParams.get('redirect_uri')).toBe(redirectUrl);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('code_challenge')).toBeTruthy();
      expect(fixture.registrations[0]?.redirect_uris).toEqual([redirectUrl]);
      const state = url.searchParams.get('state');
      expect(state).toBeTruthy();
      const callback = new URL(redirectUrl);
      callback.searchParams.set('code', 'synthetic-forwarded-code');
      callback.searchParams.set('state', matchingState ? state! : 'foreign-state');
      const response = await fetch(callback);
      await response.text();
      expect(response.status).toBe(matchingState ? 200 : 400);
      expect(await exited, stderr).toBe(matchingState ? 0 : 1);

      const [definition] = await loadServerDefinitions({ configPath });
      const persistence = await buildOAuthPersistence(definition!);
      if (matchingState) {
        expect(fixture.tokenRequests).toHaveLength(1);
        expect(fixture.tokenRequests[0]?.get('code')).toBe('synthetic-forwarded-code');
        expect(fixture.tokenRequests[0]?.get('redirect_uri')).toBe(redirectUrl);
        expect(fixture.tokenRequests[0]?.get('client_id')).toBe(url.searchParams.get('client_id'));
        const verifier = fixture.tokenRequests[0]?.get('code_verifier');
        expect(verifier).toBeTruthy();
        expect(createHash('sha256').update(verifier!).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
        expect(await persistence.readTokens()).toMatchObject({ access_token: 'synthetic-access-token' });
      } else {
        expect(fixture.tokenRequests).toHaveLength(0);
        expect(await persistence.readTokens()).toBeUndefined();
      }
      await isolated.assertAmbientVaultUntouched();
    } finally {
      clearTimeout(killTimer);
      if (child.exitCode === null) child.kill('SIGKILL');
      await exited;
      await close(proxy);
      await fixture.close();
    }
  },
  20000
);

async function listen(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
