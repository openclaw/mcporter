import { describe, expect, it } from 'vitest';
import type { ServerDefinition } from '../src/config-schema.js';
import { materializeHeaders } from '../src/runtime-header-utils.js';

describe('materializeHeaders', () => {
  const server: ServerDefinition = {
    name: 'fixture',
    command: { kind: 'http', url: new URL('https://example.com') },
    env: {},
  };

  it.each([
    ['synthetic', 'Bearer synthetic'],
    ['Bearer synthetic', 'Bearer synthetic'],
    ['bEaReR  synthetic', 'bEaReR  synthetic'],
    ['BearerXYZ', 'Bearer BearerXYZ'],
    ['Basic synthetic', 'Bearer Basic synthetic'],
    ['${OTHER}', 'Bearer ${OTHER}'],
  ])('only recognizes an existing Bearer scheme for %s', (value, expected) => {
    const headers = materializeHeaders({ ...server, bearerTokenEnv: 'TOKEN', env: { TOKEN: value } });
    expect(headers).toEqual({ Authorization: expected });
  });

  it.each(['', '  \t ', 'synthetic\r\nheader'])('rejects blank or invalid values without disclosing them', (value) => {
    const resolve = () => materializeHeaders({ ...server, bearerTokenEnv: 'TOKEN', env: { TOKEN: value } });
    expect(resolve).toThrow(/TOKEN.*fixture/);
    expect(resolve).not.toThrow(/synthetic/);
  });

  it.each([
    ['$env:HEADER_TOKEN', 'Basic synthetic', 'Basic synthetic'],
    ['Bearer ${HEADER_TOKEN}', 'synthetic', 'Bearer synthetic'],
    ['Bearer ${HEADER_TOKEN}', 'Bearer synthetic', 'Bearer Bearer synthetic'],
  ])('preserves explicit header template %s', (Authorization, value, expected) => {
    const command = { ...server.command, headers: { Authorization } };
    expect(materializeHeaders({ ...server, command, env: { HEADER_TOKEN: value } })).toEqual({
      Authorization: expected,
    });
  });

  it('propagates a helpful error when placeholder resolution fails', () => {
    const command = { ...server.command, headers: { Authorization: 'Bearer ${HEADER_TOKEN}' } };
    expect(() => materializeHeaders({ ...server, command })).toThrow(/Failed to resolve header 'Authorization'/);
  });

  it('returns undefined when no headers are provided', () => {
    const headers = materializeHeaders(server);
    expect(headers).toBeUndefined();
  });
});
