import { describe, expect, it } from 'vitest';

import { extractEphemeralServerFlags } from '../src/cli/ephemeral-flags.js';

describe('extractEphemeralServerFlags', () => {
  it('preserves repeated arguments and empty values and stops at the literal boundary', () => {
    const args = [
      '--stdio=node',
      '--stdio-arg',
      'first',
      '--stdio-arg=--second',
      '--env=A=x=y',
      '--env',
      'B=',
      '--',
      '--env',
      'A=z',
    ];
    expect(extractEphemeralServerFlags(args)).toEqual({
      stdioCommand: 'node',
      stdioArgs: ['first', '--second'],
      env: { A: 'x=y', B: '' },
    });
    expect(args).toEqual(['--', '--env', 'A=z']);
  });

  it('parses HTTP URLs, headers, and env overrides', () => {
    const args = [
      '--http-url',
      'https://mcp.example.com/mcp',
      '--env',
      'TOKEN=abc',
      '--header',
      'Authorization=$env:API_TOKEN',
      '--header',
      'X-Tenant=biz=unit',
      'list',
    ];
    const spec = extractEphemeralServerFlags(args);
    expect(spec).toEqual({
      httpUrl: 'https://mcp.example.com/mcp',
      env: { TOKEN: 'abc' },
      headers: { Authorization: '$env:API_TOKEN', 'X-Tenant': 'biz=unit' },
    });
    expect(args).toEqual(['list']);
  });

  it('rejects malformed ad-hoc headers', () => {
    expect(() =>
      extractEphemeralServerFlags(['--http-url', 'https://mcp.example.com/mcp', '--header', 'oops'])
    ).toThrow("Flag '--header' requires KEY=value.");
  });

  it('captures stdio commands and additional args', () => {
    const args = ['--stdio', 'bun run ./server.ts', '--stdio-arg', '--watch', 'call'];
    const spec = extractEphemeralServerFlags(args);
    expect(spec).toEqual({ stdioCommand: 'bun run ./server.ts', stdioArgs: ['--watch'] });
    expect(args).toEqual(['call']);
  });

  it('records name/description/persist metadata', () => {
    const args = [
      '--http-url',
      'https://mcp.example.com/mcp',
      '--name',
      'example',
      '--description',
      'Test',
      '--persist',
      'config.json',
    ];
    const spec = extractEphemeralServerFlags(args);
    expect(spec).toEqual({
      httpUrl: 'https://mcp.example.com/mcp',
      name: 'example',
      description: 'Test',
      persistPath: 'config.json',
    });
    expect(args).toEqual([]);
  });

  it('accepts --insecure as a hidden alias for --allow-http', () => {
    const args = ['--http-url', 'http://mcp.example.com/mcp', '--insecure'];
    const spec = extractEphemeralServerFlags(args);
    expect(spec).toEqual({ httpUrl: 'http://mcp.example.com/mcp', allowInsecureHttp: true });
    expect(args).toEqual([]);
  });

  it('accepts --sse as a hidden alias for --http-url', () => {
    const args = ['--sse', 'https://mcp.example.com/sse'];
    const spec = extractEphemeralServerFlags(args);
    expect(spec).toEqual({ httpUrl: 'https://mcp.example.com/sse' });
    expect(args).toEqual([]);
  });

  it('accepts --flag=value for value-taking flags', () => {
    const args = [
      '--http-url=https://mcp.example.com/mcp?a=b',
      '--header=X-Tenant=biz=unit',
      '--env=TOKEN=abc',
      '--name=demo',
      'list',
    ];
    const spec = extractEphemeralServerFlags(args);
    expect(spec).toEqual({
      httpUrl: 'https://mcp.example.com/mcp?a=b',
      headers: { 'X-Tenant': 'biz=unit' },
      env: { TOKEN: 'abc' },
      name: 'demo',
    });
    expect(args).toEqual(['list']);
  });

  it('accepts inline values for stdio flags and --sse', () => {
    const args = ['--stdio=bun run ./server.ts', '--stdio-arg=--port=3000', 'call'];
    expect(extractEphemeralServerFlags(args)).toEqual({
      stdioCommand: 'bun run ./server.ts',
      stdioArgs: ['--port=3000'],
    });
    expect(args).toEqual(['call']);
    expect(extractEphemeralServerFlags(['--sse=https://mcp.example.com/sse'])).toEqual({
      httpUrl: 'https://mcp.example.com/sse',
    });
  });

  it('rejects empty inline values', () => {
    expect(() => extractEphemeralServerFlags(['--cwd='])).toThrow("Flag '--cwd' requires a value.");
  });

  it('names the alias that is missing a value', () => {
    expect(() => extractEphemeralServerFlags(['--sse'])).toThrow("Flag '--sse' requires a value.");
    expect(() => extractEphemeralServerFlags(['--http-url'])).toThrow("Flag '--http-url' requires a value.");
  });

  it('leaves unrecognized --flag=value tokens alone', () => {
    const args = ['--output=json', '--allow-http=true'];
    expect(extractEphemeralServerFlags(args)).toBeUndefined();
    expect(args).toEqual(['--output=json', '--allow-http=true']);
  });
});
