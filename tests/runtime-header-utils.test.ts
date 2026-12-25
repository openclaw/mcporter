import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerDefinition } from '../src/config-schema.js';
import { materializeHeaders } from '../src/runtime-header-utils.js';

describe('materializeHeaders', () => {
  const server: ServerDefinition = {
    name: 'fixture',
    command: { kind: 'http', url: new URL('https://example.com') },
    env: {},
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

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

  it.each([
    ['set', 'from-env', { 'x-key': 'from-env' }],
    ['unset', undefined, { 'X-Key': 'static' }],
    ['blank', '  ', { 'X-Key': 'static' }],
    ['invalid', 'a\r\nb', { 'X-Key': 'static' }],
  ])('uses the static header unless the variable is usable: %s', (_case, value, expected) => {
    const definition = { ...server, httpHeaders: { 'X-Key': 'static' }, envHttpHeaders: { 'x-key': 'KEY' } };
    expect(materializeHeaders({ ...definition, env: value === undefined ? {} : { KEY: value } })).toEqual(expected);
  });

  it('keeps an empty literal header and omits an optional one that is unset', () => {
    const headers = materializeHeaders({
      ...server,
      httpHeaders: { 'X-Empty': '' },
      envHttpHeaders: { 'X-Optional': 'OPTIONAL' },
    });
    expect(headers).toEqual({ 'X-Empty': '' });
  });

  it('picks the same header whatever order case variants are stored in', () => {
    for (const httpHeaders of [
      { 'X-Key': 'a', 'x-key': 'b' },
      { 'x-key': 'b', 'X-Key': 'a' },
    ]) {
      expect(materializeHeaders({ ...server, httpHeaders })).toEqual({ 'x-key': 'b' });
    }
  });

  it('treats a variable named like an inherited property as unset', () => {
    expect(materializeHeaders({ ...server, envHttpHeaders: { 'X-Key': 'toString' } })).toBeUndefined();
  });

  it.each([
    ['win32', { 'X-Key': 'override' }],
    ['linux', { 'X-Key': 'inherited' }],
  ] as const)('matches variable names as %s does', (platform, expected) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    const headers = materializeHeaders({
      ...server,
      envHttpHeaders: { 'X-Key': 'FIXTURE_KEY' },
      env: { FIXTURE_KEY: 'inherited', fixture_key: 'override' },
    });
    expect(headers).toEqual(expected);
  });

  it('lets headers and bearerTokenEnv win over native headers', () => {
    const headers = materializeHeaders({
      ...server,
      command: { ...server.command, headers: { 'x-own': '${UNSET:-}' } } as ServerDefinition['command'],
      httpHeaders: { 'X-Own': 'static', AUTHORIZATION: 'Basic static' },
      bearerTokenEnv: 'TOKEN',
      env: { TOKEN: 'synthetic' },
    });
    expect(headers).toEqual({ 'x-own': '', Authorization: 'Bearer synthetic' });
  });

  it('returns undefined when no headers are provided', () => {
    const headers = materializeHeaders(server);
    expect(headers).toBeUndefined();
  });
});
