import { describe, expect, it } from 'vitest';
import { parseServeArgs } from '../src/cli/serve-command.js';

describe('serve command arguments', () => {
  it('defaults to stdio and parses server filters', () => {
    expect(parseServeArgs(['--servers', 'alpha,beta'])).toEqual({
      mode: 'stdio',
      port: undefined,
      host: undefined,
      servers: ['alpha', 'beta'],
    });
  });

  it('parses streamable HTTP mode', () => {
    expect(parseServeArgs(['--http=3210', '--host', 'localhost'])).toEqual({
      mode: 'http',
      port: 3210,
      host: 'localhost',
      servers: undefined,
    });
  });

  it('parses equals-form host overrides', () => {
    expect(parseServeArgs(['--http', '3210', '--host=0.0.0.0'])).toEqual({
      mode: 'http',
      port: 3210,
      host: '0.0.0.0',
      servers: undefined,
    });
  });

  it('collects allowed hosts in both flag forms', () => {
    expect(
      parseServeArgs(['--allow-host', 'MyMac.local', '--http=8080', '--allow-host=[::1]:9000']).allowedHosts
    ).toEqual(['mymac.local', '[::1]:9000']);
    expect(parseServeArgs(['--http=8080', '--allow-host=büro.test:8443']).allowedHosts).toEqual([
      'xn--bro-hoa.test:8443',
    ]);
    expect(parseServeArgs(['--http=8080', '--allow-host=paral·lel.test']).allowedHosts).toEqual([
      'xn--parallel-koa.test',
    ]);
    expect(() => parseServeArgs(['--allow-host', 'mymac.local'])).toThrow("can only be used with '--http'");
    expect(() => parseServeArgs(['--http', '8080', '--allow-host'])).toThrow('--allow-host');
  });

  it.each(['https://demo.test', 'demo.test/path', 'demo.test:', 'demo.test:65536', '*.test', '::1'])(
    'requires a host and optional port for %s',
    (host) => {
      expect(() => parseServeArgs(['--http', '8080', '--allow-host', host])).toThrow('--allow-host');
    }
  );

  it('rejects invalid ports', () => {
    expect(() => parseServeArgs(['--http', 'nope'])).toThrow("Invalid HTTP port 'nope'");
    expect(() => parseServeArgs(['--http='])).toThrow("Flag '--http' requires a port.");
  });

  it('rejects conflicting stdio and HTTP modes', () => {
    expect(() => parseServeArgs(['--stdio', '--http', '3210'])).toThrow(
      "Flags '--stdio' and '--http' cannot be used together."
    );
  });

  it('rejects host overrides without HTTP mode', () => {
    expect(() => parseServeArgs(['--host', '0.0.0.0'])).toThrow("Flag '--host' can only be used with '--http'.");
  });
});
