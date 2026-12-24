import { describe, expect, it, vi } from 'vitest';
import { CliUsageError } from '../src/cli/errors.js';

process.env.MCPORTER_DISABLE_AUTORUN = '1';
const cliModulePromise = import('../src/cli.js');

describe('CLI call argument parsing', () => {
  it.each(['__proto__', 'constructor', 'toString'])('treats %s as a literal selector, tool, or value', async (key) => {
    const { parseCallArguments } = await cliModulePromise;
    expect(parseCallArguments([key, 'echo']).selector).toBe(key);
    expect(parseCallArguments(['demo', key]).tool).toBe(key);
    expect(parseCallArguments(['demo', 'echo', key]).positionalArgs).toEqual([key]);
  });

  it.each([
    ['demo.echo', '__proto__=value'],
    ['demo.echo', '--__proto__', 'value'],
    ['demo.echo', '--args', '{"__proto__":"value"}'],
    ['demo.echo', '--params', '{"__proto__":"value"}'],
    ['demo.echo(__proto__: "value")'],
  ])('preserves prototype-named arguments in %j', async (...args) => {
    const { parseCallArguments } = await cliModulePromise;
    const parsed = parseCallArguments(args);
    expect(parsed.args).toStrictEqual({ ['__proto__']: 'value' });
  });

  it('preserves nested data keys in function-call objects', async () => {
    const { parseCallArguments } = await cliModulePromise;
    const parsed = parseCallArguments(['demo.echo(data: {__proto__: {marker: "value"}})']);
    expect(parsed.args).toStrictEqual({ data: { ['__proto__']: { marker: 'value' } } });
  });

  it('treats quoted stdio commands as ad-hoc servers without --stdio', async () => {
    const { parseCallArguments } = await cliModulePromise;
    const parsed = parseCallArguments(['npx -y vercel-domains-mcp', 'domain=answeroverflow.com']);
    expect(parsed.selector).toBeUndefined();
    expect(parsed.ephemeral?.stdioCommand).toBe('npx -y vercel-domains-mcp');
    expect(parsed.args).toEqual({ domain: 'answeroverflow.com' });
  });

  it('falls back to default call timeout when env is empty', async () => {
    vi.stubEnv('MCPORTER_CALL_TIMEOUT', '');
    try {
      const { resolveCallTimeout } = await cliModulePromise;
      expect(resolveCallTimeout()).toBe(60_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts server and tool as separate positional arguments', async () => {
    const { parseCallArguments } = await cliModulePromise;
    const parsed = parseCallArguments(['chrome-devtools', 'list_pages']);
    expect(parsed.selector).toBe('chrome-devtools');
    expect(parsed.tool).toBe('list_pages');
    expect(parsed.args).toEqual({});
  });

  it('captures timeout flag values', async () => {
    const { parseCallArguments } = await cliModulePromise;
    const parsed = parseCallArguments(['chrome-devtools', '--timeout', '2500', '--tool', 'list_pages']);
    expect(parsed.selector).toBe('chrome-devtools');
    expect(parsed.tool).toBe('list_pages');
    expect(parsed.timeoutMs).toBe(2500);
  });

  it('parses function-call syntax with named arguments', async () => {
    const { parseCallArguments } = await cliModulePromise;
    const parsed = parseCallArguments(['linear.create_comment(issueId: "ISSUE-123", notify: false)']);
    expect(parsed.server).toBe('linear');
    expect(parsed.tool).toBe('create_comment');
    expect(parsed.args).toEqual({ issueId: 'ISSUE-123', notify: false });
  });

  it('parses HTTP call expressions with named arguments', async () => {
    const { parseCallArguments } = await cliModulePromise;
    const parsed = parseCallArguments(['https://www.shadcn.io/api/mcp.getComponent(component: "vortex")']);
    expect(parsed.server).toBe('https://www.shadcn.io/api/mcp');
    expect(parsed.tool).toBe('getComponent');
    expect(parsed.args).toEqual({ component: 'vortex' });
  });

  it('rejects conflicting server names between flags and call syntax', async () => {
    const { parseCallArguments } = await cliModulePromise;
    expect(() => parseCallArguments(['--server', 'github', 'linear.create_comment(issueId: "123")'])).toThrow(
      /Conflicting server names/
    );
    expect(() => parseCallArguments(['linear.create_comment(issueId: "123")', '--server', 'github'])).toThrow(
      /Conflicting server names/
    );
  });

  it('rejects conflicting tool names between flags and call syntax', async () => {
    const { parseCallArguments } = await cliModulePromise;
    expect(() => parseCallArguments(['--tool', 'delete', 'linear.create(issueId: "123")'])).toThrow(
      /Conflicting tool names/
    );
    expect(() => parseCallArguments(['linear.create(issueId: "123")', '--tool', 'delete'])).toThrow(
      /Conflicting tool names/
    );
  });

  it('does not replay a flag that sits between a split alias value and the call', async () => {
    const { parseCallArguments } = await cliModulePromise;
    const split = parseCallArguments(['server:', 'demo', '--text', 'old', 'echo(text: "new")']);
    expect(split.server).toBe('demo');
    expect(split.tool).toBe('echo');
    expect(split.args).toEqual({ text: 'new' });

    const joined = parseCallArguments(['server:demo', '--text', 'old', 'echo(text: "new")']);
    expect(joined.server).toBe('demo');
    expect(joined.args).toEqual({ text: 'new' });

    const later = parseCallArguments(['server:', 'demo', 'echo(text: "new")', '--text', 'old']);
    expect(later.server).toBe('demo');
    expect(later.args).toEqual({ text: 'old' });

    const tool = parseCallArguments(['tool:', 'echo', '--text', 'old', 'demo.echo(text: "new")']);
    expect(tool.server).toBe('demo');
    expect(tool.tool).toBe('echo');
    expect(tool.args).toEqual({ text: 'new' });
  });

  it('validates server and tool aliases as strings', async () => {
    const { parseCallArguments } = await cliModulePromise;
    expect(() => parseCallArguments(['linear', 'tool=42'])).toThrow("Argument 'tool' must be a string value");
    expect(() => parseCallArguments(['selector', 'server=42'])).toThrow("Argument 'server' must be a string value");
  });

  it('parses runtime toggles and ignores compatibility flags', async () => {
    const { parseCallArguments } = await cliModulePromise;
    const parsed = parseCallArguments([
      '',
      'linear.search',
      '--tail-log',
      '--no-oauth',
      '--yes',
      '--raw-strings',
      'id=123',
    ]);
    expect(parsed).toMatchObject({
      tailLog: true,
      disableOAuth: true,
      rawStrings: true,
      args: { id: '123' },
    });
  });

  it.each(['--args', '--params', '--json'])('treats bad %s input as a usage error', async (flag) => {
    const { parseCallArguments } = await cliModulePromise;
    for (const args of [[], ['{'], ['[]']]) {
      expect(() => parseCallArguments(['demo.search', flag, ...args])).toThrow(CliUsageError);
    }
  });

  it('reports invalid JSON argument payloads and malformed long flags', async () => {
    const { parseCallArguments } = await cliModulePromise;
    expect(() => parseCallArguments(['linear.search', '--args', '{bad'])).toThrow('Unable to parse --args');
    expect(() => parseCallArguments(['linear.search', '--params', '{bad'])).toThrow('Unable to parse --params');
    expect(() => parseCallArguments(['linear.search', '--params', '[]'])).toThrow('--params must be a JSON object');
    expect(() => parseCallArguments(['linear.search', '--json', '[]'])).toThrow('--json must be a JSON object');
    expect(() => parseCallArguments(['linear.search', '---bad', 'value'])).toThrow(CliUsageError);
  });

  it('surfaces a helpful error when function-call syntax cannot be parsed', async () => {
    const { parseCallArguments } = await cliModulePromise;
    expect(() => parseCallArguments(['linear.create_comment(oops)'])).toThrow(CliUsageError);
  });
});
