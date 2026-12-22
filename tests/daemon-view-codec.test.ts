import { expect, it } from 'vitest';
import { z } from 'zod';
import { connectionIdentity } from '../src/daemon/connection-identity.js';
import { decodeView, encodeViewDefinition } from '../src/daemon/view-codec.js';

it('keeps the vault encryption policy on definitions sent to the daemon', () => {
  const { definitions } = decodeView({
    definitions: [
      {
        name: 'api',
        command: { kind: 'http', url: 'https://example.com/mcp' },
        auth: 'oauth',
        oauthVaultEncryption: 'required',
      },
    ],
  });
  expect(definitions[0]?.oauthVaultEncryption).toBe('required');
});

it('sends a positive default or an omitted timeout to earlier daemons and restores the opt-out on new ones', () => {
  const legacy = z.object({
    mode: z.enum(['keep-alive', 'ephemeral']),
    idleTimeoutMs: z.number().positive().optional(),
  });
  const base = { name: 'api', command: { kind: 'http' as const, url: new URL('https://example.com/mcp') } };
  for (const idleTimeoutMs of [undefined, 0, 100, 14_400_000]) {
    const input = { ...base, lifecycle: { mode: 'keep-alive' as const, idleTimeoutMs } };
    const encoded = encodeViewDefinition(input);
    const expected = idleTimeoutMs ?? 14_400_000;
    expect(legacy.parse(encoded.lifecycle).idleTimeoutMs).toBe(expected === 0 ? undefined : expected);
    const view = decodeView(JSON.parse(JSON.stringify({ definitions: [encoded] })));
    expect(view.definitions[0]?.lifecycle).toEqual({ mode: 'keep-alive', idleTimeoutMs: expected });
  }
});

it('pools implicit and explicit four-hour policies while isolating the opt-out', () => {
  const base = { name: 'api', command: { kind: 'http' as const, url: new URL('https://example.com/mcp') } };
  const identity = (idleTimeoutMs?: number) =>
    connectionIdentity({ ...base, lifecycle: { mode: 'keep-alive', idleTimeoutMs } });
  expect(identity()).toBe(identity(14_400_000));
  expect(identity()).not.toBe(identity(0));
});
