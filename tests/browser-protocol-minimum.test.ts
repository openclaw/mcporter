import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { expect, it, vi } from 'vitest';
import {
  allowBrowserProtocolRollback,
  BrowserProtocolMinimumError,
  matchesBrowserProtocolRollback,
  retainBrowserProtocolMinimum,
  revokeBrowserProtocolRollback,
} from '../src/daemon/browser-protocol-minimum.js';

it('keeps a restarted relay at v3 after rollback expires or is revoked', async () => {
  const aliases = ['paired-relay'];
  const state = {
    owner: 'host',
    profile: 'chrome',
    listener: 'relay:18797',
    transportUrl: 'http://127.0.0.1:18797',
    keyId: 'key',
    olderHost: true,
  };
  execFileSync(process.execPath, [
    '--import',
    'tsx',
    '--input-type=module',
    '-e',
    "import { retainBrowserProtocolMinimum } from './src/daemon/browser-protocol-minimum.ts'; await retainBrowserProtocolMinimum(...JSON.parse(process.argv[1]));",
    JSON.stringify([aliases, 3, { ...state, olderHost: false }]),
  ]);
  const requestV2 = () => retainBrowserProtocolMinimum(aliases, 2, state);
  using clock = vi.spyOn(Date, 'now');
  for (const end of ['expire', 'revoke']) {
    const refusal: unknown = await requestV2().catch((error: unknown) => error);
    assert(refusal instanceof BrowserProtocolMinimumError, 'v2 was admitted without rollback consent');
    const confirmation = /relay-rollback ([0-9a-f]{64}) /.exec(refusal.message)?.[1];
    assert(confirmation);
    await allowBrowserProtocolRollback(confirmation, (pending) =>
      matchesBrowserProtocolRollback(pending, aliases, state)
    );
    await requestV2();
    if (end === 'expire') clock.mockReturnValue(Date.now() + 60 * 60_000);
    else await revokeBrowserProtocolRollback(confirmation);
    await expect(requestV2(), end).rejects.toBeInstanceOf(BrowserProtocolMinimumError);
  }
});
