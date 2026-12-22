import fs from 'node:fs';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { helpTarget, parseCliArguments } from '../src/cli/arguments.js';
import { CALL_TARGET_FLAGS, COMMAND_OPTIONS, GLOBAL_FLAGS, registeredFlags } from '../src/cli/command-options.js';
import { expectValue, HELP_FLAGS, VERSION_FLAGS } from '../src/cli/flag-utils.js';
import { CliUsageError } from '../src/cli/errors.js';
import { parseCallArguments } from '../src/cli/call-arguments.js';
import { runGeneratedCli } from '../src/cli/generate/arguments.js';
import { parseGenerateFlags } from '../src/cli/generate/flags.js';
import * as discovery from '../src/config/path-discovery.js';

process.env.MCPORTER_DISABLE_AUTORUN = '1';
const { runCli } = await import('../src/cli.js');

const commands = Object.entries(COMMAND_OPTIONS);
const options = commands.flatMap(([command, spec]) =>
  [...GLOBAL_FLAGS, ...(spec.values ?? []), ...(spec.optional ?? []), ...(spec.switches ?? [])].map((flag) => ({
    command,
    flag,
    optional: spec.optional?.includes(flag),
    toggle: spec.switches?.includes(flag),
  }))
);

describe('root argument parsing', () => {
  const output: string[] = [];
  beforeEach(() => {
    vi.spyOn(discovery, 'resolveConfigPath').mockImplementation(() => {
      throw new Error('unexpected config discovery');
    });
    output.length = 0;
    for (const stream of ['log', 'error'] as const)
      vi.spyOn(console, stream).mockImplementation((message) => {
        output.push(String(message));
      });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it.each(options)(
    '$command $flag rejects blank values and gives help precedence',
    async ({ command, flag, optional, toggle }) => {
      const prefix = command.split(' ');
      const invalid = [[flag + '='], [flag + '=  ']];
      if (!toggle) invalid.push([flag, ''], [flag, ' \t ']);
      if (!toggle && !optional) invalid.push([flag], [flag, '--config', 'other.json'], [flag, '--unknown-flag']);
      for (const suffix of invalid) {
        await expect(runCli([...prefix, ...suffix])).rejects.toMatchObject({
          name: 'CliUsageError',
          message: expect.stringContaining(flag),
        });
      }
      for (const help of HELP_FLAGS) {
        output.length = 0;
        await runCli([...prefix, 'fixture', flag, help]);
        expect(output.join('\n')).toContain(`mcporter ${command}`);
        expect(process.exitCode).toBe(0);
      }
    }
  );

  it.each(options.filter(({ toggle }) => !toggle))(
    '$command $flag accepts dash-leading data and never consumes a registered flag',
    ({ command, flag, optional }) => {
      const spec = COMMAND_OPTIONS[command]!;
      const prefix = [...command.split(' '), ...Array(spec.min ?? (spec.target ? 1 : 0)).fill('fixture')];
      if (spec.required) prefix.push(spec.required[0] + '=fixture');
      for (const value of [
        '-1.5',
        '-1001234567',
        '- first item',
        '-foo bar',
        '-5d',
        '- first\n- second',
        '-',
        '-x',
        '--not a flag',
      ]) {
        const parsed = parseCliArguments([...prefix, flag, value]);
        if (GLOBAL_FLAGS.includes(flag)) expect(parsed.globalFlags[flag]).toBe(value);
        else expect(parsed.args.slice(-2)).toEqual([flag, value]);
      }
      for (const value of ['--help', '-h', '--unknown-flag', '-1.5']) {
        const parsed = parseCliArguments([...prefix, flag + '=' + value]);
        if (GLOBAL_FLAGS.includes(flag)) expect(parsed.globalFlags[flag]).toBe(value);
        else expect(parsed.args.at(-1)).toBe(flag + '=' + value);
      }
      const registered = registeredFlags(command);
      for (const other of [...registered, '--unknown-flag']) {
        const tokens = [other, other + '=anything'];
        if (registered.includes(other)) tokens.push(other + '=first\nsecond');
        for (const value of tokens) {
          // Optional paths may be omitted before the next flag. Their value reader must still reject it.
          const parse = optional
            ? () => expectValue(flag, value, 2, registered)
            : () => parseCliArguments([...prefix, flag, value]);
          expect(parse).toThrow(`Flag '${flag}' requires`);
        }
      }
    }
  );

  it.each(commands)(
    '%s handles help before the command and validates targets before discovery',
    async (command, spec) => {
      const tokens = command.split(' ');
      await runCli(['--config', '--help', ...tokens]);
      expect(output.join('\n')).toContain(`mcporter ${command}`);
      if (spec.target)
        await expect(runCli([...tokens, ...(spec.targetWhen?.slice(0, 1) ?? [])])).rejects.toThrow(CliUsageError);
      for (const blank of ['', '  ']) await expect(runCli([...tokens, blank])).rejects.toThrow(CliUsageError);
    }
  );

  it.each([
    { args: ['call', 'demo.echo', 'help'], command: 'call' },
    { args: ['demo.echo', '-h'], command: 'call' },
    { args: ['demo', '--help'], command: 'list' },
    { args: ['help', 'demo'], command: 'list' },
    { args: ['list-tools', '--help'], command: 'list' },
    { args: ['resources', '-h'], command: 'resource' },
  ])('routes help on $args without looking up the target', async ({ args, command }) => {
    await runCli(args);
    expect(output.join('\n')).toContain(`Usage: mcporter ${command} `);
  });

  it.each([
    ['help', 'config', 'remove'],
    ['config', '-h', 'remove', 'demo'],
    ['--root=', 'config', '--config', 'demo', 'remove', 'demo', '--help'],
  ])('routes nested help for %j', async (...argv) => {
    await runCli(argv);
    expect(output.join('\n')).toContain('mcporter config remove');
  });

  it.each([
    ['--config', '', 'config', 'remove', 'demo'],
    ['config', 'remove', 'demo', '--config=one', '--config=  '],
    ['config', 'add', 'demo', '   ', '--command=node'],
    ['config', 'remove', 'demo', '--typo'],
    ['config', 'remove', '--version'],
    ['vault', 'clear', '--version'],
    ['call', 'demo.echo', 'text:', '--stdio=node\nfixture', 'Alice'],
    ['config', 'add', '--dryrun', 'demo', '--url', 'https://example.invalid'],
    ['config', 'add', 'demo'],
    ['generate-cli', '--output=demo.ts'],
    ['vault', 'set', 'demo'],
    ['emit-ts', 'demo'],
    ['list', '--brief'],
    ['list', '--stdio-arg=--verbose'],
    ['list', '--persist', 'copy.json'],
    ['list', '--insecure'],
    ['config', 'remove', 'demo', 'extra'],
    ['call', 'demo.echo', 'text=@never-read', '--future-argument='],
    ['demo.echo', '--future-argument', '   '],
    ['call', 'demo.'],
    ['demo.   '],
    ['call', 'My Server.()'],
    ['call', '()'],
    ['call', 'echo()'],
    ['call', '--server', 'demo', ' ()'],
    ['call', '.tool'],
    ['call', 'demo.echo', 'text:'],
    ['call', 'demo.echo', 'display name:', '--config', 'cfg.json', 'Alice'],
    ['call', 'display name:', '--config', 'cfg.json', 'Alice', '--server', 'demo', '--tool', 'echo'],
    ['call', 'text:', '--server', 'demo', '--tool', 'echo'],
    ['list', '--stdio', '""'],
    ['call', "--stdio='' node", '--tool=echo'],
    ['generate-cli', '--command', '"  " server'],
    ['config', 'add', 'svc', '"" server'],
    ['call', 'demo.echo', 'text:', '--jsn'],
    ['demo.echo', 'text:', '--config', 'file'],
    ['call', 'demo.echo', 'tool=  '],
    ['call', '--tool=echo', 'query=value'],
    ['call', 'query:value'],
    ['query=example.com'],
    ['query:example.com'],
    ['call', 'tool=echo'],
    ['call', 'tool:', 'echo'],
    ['config', 'remove', '--', ''],
    ['config', 'remove', 'demo', '--', '--config='],
    ['call', 'demo.echo', 'server='],
    ['call', 'demo.echo', 'server=other', 'tool='],
    ['call', '--http-url', 'https://example.invalid/mcp', 'demo', '-1.5', 'tool='],
    ['list-tools', '--timeout', ''],
    ['resources', 'demo', '   '],
    ['daemon', 'restart', '--log-file', '--log'],
    ['call', '--server', '--config', 'other', 'demo'],
  ])('stops before discovery for %j', async (...tokens) => {
    await expect(runCli(tokens)).rejects.toThrow(CliUsageError);
  });

  it.each(['server', 'tool'] as const)(
    'checks file-backed %s overrides after raw flags and before discovery',
    async (key) => {
      const read = vi.spyOn(fs, 'readFileSync').mockReturnValueOnce(Buffer.from(' \n'));
      const args = ['call', 'demo.echo', key + '=@blank.txt'];
      await expect(runCli([...args, '--config='])).rejects.toThrow('--config');
      expect(read).not.toHaveBeenCalled();
      await expect(runCli(args)).rejects.toThrow(key);
      expect(read).toHaveBeenCalledExactlyOnceWith('blank.txt');
      const target = key === 'server' ? '--tool=echo' : '--server=demo';
      read.mockReturnValueOnce(Buffer.alloc(0));
      await expect(runCli(['call', target, key + '=@empty.txt'])).rejects.toThrow(key);
      read.mockReturnValueOnce(Buffer.from('fixture'));
      const leading = parseCliArguments(['call', target, key + '=@name.txt']);
      expect(parseCallArguments(leading.args.slice(1))[key]).toBe('fixture');
      expect(discovery.resolveConfigPath).not.toHaveBeenCalled();
    }
  );

  it.each(CALL_TARGET_FLAGS)('validates named data in the original order around %s', async (flag) => {
    const target = [flag + '=fixture', '--tool=echo'];
    const data = ['display name:', '--config', 'other.json', 'Alice'];
    for (const tokens of [
      [...target, ...data],
      [...data, ...target],
    ]) {
      await expect(runCli(['call', ...tokens])).rejects.toThrow('display name');
    }
  });

  it.each(['bundle', 'compile'])('keeps a bare --%s separate from later generator targets', (key) => {
    const { args } = parseCliArguments(['generate-cli', '--' + key, '--root=project', '--runtime=node', 'demo']);
    expect(parseGenerateFlags(args.slice(1))).toMatchObject({ [key]: true, runtime: 'node', server: 'demo' });
  });

  it('keeps a registered help tool callable while routing help requests to the requested tool', async () => {
    const program = new Command();
    const invoke = vi.fn();
    program.command('help').action(invoke);
    const echo = program.command('echo').option('--text <value>').action(invoke);
    const show = vi.spyOn(echo, 'outputHelp').mockImplementation(() => {});
    await runGeneratedCli(program, ['help', 'echo']);
    await runGeneratedCli(program, ['echo', '--text', '-h']);
    expect(show).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalled();
    await runGeneratedCli(program, ['help']);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it.each([
    ['vault', 'set', '--stdin'],
    ['vault', 'clear'],
    ['config', 'logout'],
    ['auth'],
    ['resource'],
    ['inspect-cli'],
    ['emit-ts', '--out=demo.ts'],
    ['generate-cli'],
    ['list'],
  ])('accepts a literal target for %j but rejects blank ones', (...command) => {
    const args = [...command, '--', '--help'];
    expect(helpTarget(args)).toBeUndefined();
    expect(parseCliArguments(args).args).toEqual(args);
    expect(() => parseCliArguments([...command, '--', '   '])).toThrow(CliUsageError);
  });

  it('checks the actual short aliases of generated commands and their parent', async () => {
    const program = new Command().option('-o, --output <value>').option('-t, --timeout <value>');
    const invoke = vi.fn();
    program.command('echo').option('-q, --query <text>').action(invoke);
    for (const value of ['-o', '-o=json', '-q', '-q=x', '--output', '--query=x', '--jsn']) {
      await expect(runGeneratedCli(program, ['echo', '--query', value])).rejects.toThrow('--query');
    }
    expect(invoke).not.toHaveBeenCalled();
    for (const value of ['- first item', '-open', '-test case', '-1.5', '-1001234567']) {
      await runGeneratedCli(program, ['echo', '--query', value]);
      expect(invoke.mock.lastCall?.[0]).toMatchObject({ query: value });
      expect(program.opts()).toEqual({});
    }
    await runGeneratedCli(program, ['echo', '--query=-o']);
    expect(invoke.mock.lastCall?.[0]).toMatchObject({ query: '-o' });
  });

  it('retains positional values and literal dashes without swallowing flags', () => {
    for (const value of ['-1.5', '-1001234567', '- first item', '-5d', '-x', '-']) {
      for (const args of [
        ['call', 'demo', 'echo', value],
        ['config', 'get', value],
        ['config', 'add', 'demo', 'node', '--args', value],
      ]) {
        expect(parseCliArguments(args).args).toEqual(args);
      }
    }
    for (const flag of VERSION_FLAGS) expect(() => parseCliArguments(['--config', flag, 'list'])).toThrow('--config');
    expect(helpTarget(['call', 'demo.echo', '--text', 'help'])).toBeUndefined();
  });

  it('binds separate colon values and preserves explicit payload fields', () => {
    for (const value of ['-x', '- first item', '--not a flag']) {
      const { args } = parseCliArguments(['call', 'demo.echo', 'text:', value]);
      expect(parseCallArguments(args.slice(1)).args.text).toBe(value);
    }
    const positional = parseCliArguments(['call', 'demo', 'echo', 'tool=']);
    expect(parseCallArguments(positional.args.slice(1))).toMatchObject({ tool: 'echo', args: { tool: '' } });
    for (const target of ['node ./server.mjs', 'https://example.invalid/mcp']) {
      const parsed = parseCliArguments(['call', target, 'echo', 'tool=']);
      expect(parseCallArguments(parsed.args.slice(1))).toMatchObject({ tool: 'echo', args: { tool: '' } });
    }
    for (const target of [['--server', 'demo'], ['server=demo'], ['--stdio', 'node', '--server', 'demo']]) {
      const parsed = parseCliArguments(['call', ...target, 'dotted.tool', 'tool=']);
      expect(parseCallArguments(parsed.args.slice(1))).toMatchObject({ tool: 'dotted.tool', args: { tool: '' } });
    }
    for (const target of [
      ['--server', 'demo', '--tool', 'echo'],
      ['demo.echo()'],
      ['demo.foo', 'tool=echo', 'server=other'],
      ['https://example.invalid/mcp.echo'],
    ]) {
      const { args } = parseCliArguments(['call', ...target, 'tool=', 'server=']);
      expect(parseCallArguments(args.slice(1))).toMatchObject({ tool: 'echo', args: { tool: '', server: '' } });
    }
  });

  it.each([
    ['server:', 'demo', 'tool:', 'echo'],
    ['tool=echo', 'server=demo'],
  ])('tracks named selector roles in %j', (...tokens) => {
    const { args } = parseCliArguments(['call', ...tokens]);
    expect(parseCallArguments(args.slice(1))).toMatchObject({ server: 'demo', tool: 'echo' });
  });

  it.each(['https://example.invalid/demo.echo?a=b', 'demo.echo(text: "a=b")', 'node demo.mjs --port=1'])(
    'recognizes selectors with separators in %s',
    (selector) => {
      expect(parseCliArguments(['call', selector]).args).toEqual(['call', selector]);
    }
  );

  it.each([['text=Done.'], ['text:Done.'], ['text:', 'Done.']])(
    'keeps named data %j out of target checks',
    (...tokens) => {
      for (const args of [
        ['--server', 'demo', '--tool', 'echo', ...tokens],
        [...tokens, '--server', 'demo', '--tool', 'echo'],
      ]) {
        const parsed = parseCliArguments(['call', ...args]);
        expect(parseCallArguments(parsed.args.slice(1))).toMatchObject({
          server: 'demo',
          tool: 'echo',
          args: { text: 'Done.' },
        });
      }
    }
  );

  it.each([['--server', 'demo'], ['server=demo'], ['--stdio', 'node'], ['--http-url', 'https://example.invalid/mcp']])(
    'keeps a leading call expression with %s ahead of its positional data',
    (...server) => {
      const { args } = parseCliArguments(['call', ...server, 'echo(text: "hello")', '-33.8', 'tool=']);
      expect(parseCallArguments(args.slice(1))).toMatchObject({
        tool: 'echo',
        args: { text: 'hello', tool: '' },
        positionalArgs: [-33.8],
      });
    }
  );

  it.each([
    ['--stdio', 'node'],
    ['--http-url', 'https://example.invalid/mcp'],
  ])('keeps ad-hoc %s tool data separate from selectors', (...transport) => {
    for (const value of ['-1.5', '- first item']) {
      const leading = parseCliArguments(['call', ...transport, value, 'echo']);
      expect(parseCallArguments(leading.args.slice(1))).toMatchObject({
        tool: 'echo',
        positionalArgs: [value === '-1.5' ? -1.5 : value],
      });
    }
    const dataFirst = parseCliArguments(['call', ...transport, 'query=OK', 'search', 'preview']);
    expect(parseCallArguments(dataFirst.args.slice(1))).toMatchObject({
      tool: 'search',
      args: { query: 'OK' },
      positionalArgs: ['preview'],
    });
    const numeric = parseCliArguments(['call', ...transport, '-1', 'search', 'tool=']);
    expect(parseCallArguments(numeric.args.slice(1))).toMatchObject({
      tool: 'search',
      args: { tool: '' },
      positionalArgs: [-1],
    });
    const bare = parseCliArguments(['call', ...transport, 'demo', 'echo', 'tool=']);
    expect(parseCallArguments(bare.args.slice(1))).toMatchObject({ tool: 'echo', args: { tool: '' } });
    const hinted = parseCliArguments(['call', ...transport, 'server=demo', 'echo', '-1.5']);
    expect(parseCallArguments(hinted.args.slice(1))).toMatchObject({
      server: 'demo',
      tool: 'echo',
      positionalArgs: [-1.5],
    });
    for (const tool of [['--tool', 'echo'], ['echo'], ['tool=echo']]) {
      const named = parseCliArguments(['call', ...transport, 'demo', ...tool, '--', 'hello']);
      expect(parseCallArguments(named.args.slice(1))).toMatchObject({ tool: 'echo', positionalArgs: ['hello'] });
      const { args } = parseCliArguments(['call', ...transport, ...tool, '-1.5', '- first item']);
      expect(parseCallArguments(args.slice(1))).toMatchObject({ tool: 'echo', positionalArgs: [-1.5, '- first item'] });
    }
  });

  it.each([
    ['--server=demo'],
    ['--mcp', 'demo'],
    ['server=demo'],
    ['--stdio=node'],
    ['--http-url=https://example.invalid/mcp'],
  ])('accepts literal tool names with %s', (...server) => {
    for (const tool of ['.tool', 'tool.']) {
      const { args } = parseCliArguments(['call', ...server, tool]);
      expect(parseCallArguments(args.slice(1)).tool).toBe(tool);
    }
  });

  it('keeps positional data before an explicit tool alias on an HTTP server', () => {
    const { args } = parseCliArguments([
      'call',
      '--http-url',
      'https://example.invalid/mcp',
      'demo',
      '-1.5',
      '- first item',
      'tool=echo',
    ]);
    expect(parseCallArguments(args.slice(1))).toMatchObject({
      selector: 'demo',
      tool: 'echo',
      positionalArgs: [-1.5, '- first item'],
    });
  });

  it('preserves a dash-leading HTTP tool name after a server hint', () => {
    const { args } = parseCliArguments(['call', '--http-url', 'https://example.invalid/mcp', 'demo', '-echo']);
    expect(parseCallArguments(args.slice(1))).toMatchObject({ selector: 'demo', tool: '-echo' });
  });

  it.each([
    ['--stdio', 'node'],
    ['--http-url', 'https://example.invalid/mcp'],
  ])('keeps short %s hints separate from literal tool arguments', (...transport) => {
    const { args } = parseCliArguments(['call', ...transport, '--tool', 'echo', '-x', '--', '-x']);
    expect(parseCallArguments(args.slice(1))).toMatchObject({ selector: '-x', tool: 'echo', positionalArgs: ['-x'] });
  });

  it.each([['echo'], ['tool=echo'], ['tool:echo'], ['tool:', 'echo'], ['tool:=echo']])(
    'preserves the HTTP server hint before %j',
    (...tool) => {
      const { args } = parseCliArguments([
        'call',
        '--http-url',
        'https://example.invalid/mcp',
        'demo',
        ...tool,
        '-1.5',
      ]);
      expect(parseCallArguments(args.slice(1))).toMatchObject({
        selector: 'demo',
        tool: 'echo',
        positionalArgs: [-1.5],
      });
    }
  );

  it.each([
    { aliases: ['server=other'], tool: 'foo.bar' },
    { aliases: ['server=other', 'tool=echo'], tool: 'echo' },
    { aliases: ['tool=echo', 'server=other'], tool: 'echo' },
  ])('overrides just the specified parts of a dotted selector with $aliases', ({ aliases, tool }) => {
    const { args } = parseCliArguments(['call', 'demo.foo.bar', ...aliases]);
    expect(parseCallArguments(args.slice(1))).toMatchObject({ server: 'other', tool, args: {} });
  });

  it('never promotes a positional path over an explicit transport', () => {
    for (const hint of ['./demo', '/some/path', '~/hint']) {
      const stdio = parseCliArguments(['call', '--stdio', 'node', '--stdio-arg', 'worker.mjs', '--tool', 'echo', hint]);
      expect(parseCallArguments(stdio.args.slice(1)).ephemeral).toEqual({
        stdioCommand: 'node',
        stdioArgs: ['worker.mjs'],
      });
      const http = parseCliArguments(['call', '--http-url', 'https://example.invalid/mcp', '--tool', 'echo', hint]);
      expect(parseCallArguments(http.args.slice(1)).ephemeral).toEqual({ httpUrl: 'https://example.invalid/mcp' });
    }
  });

  it('keeps a working directory in an inline stdio command', () => {
    expect(parseCliArguments(['list', '--stdio', 'node server ""']).args).toEqual([
      'list',
      '--stdio',
      'node server ""',
    ]);
    expect(parseCliArguments(['call', 'node worker --cwd=.', '--tool', 'echo']).args[1]).toBe('node worker --cwd=.');
    const command = 'node ./server.mjs --namespace app:';
    expect(parseCliArguments(['call', command, '--tool', 'echo']).args[1]).toBe(command);
    expect(parseCliArguments(['call', 'node .']).args).toEqual(['call', 'node .']);
  });

  it('keeps assigned values and literal tails separate from globals and help', () => {
    const literals = ['--', '', '-h', '--config', '', '--help'];
    for (const args of [
      ['record', 's'],
      ['replay', 's'],
      ['call', 'demo.echo'],
      ['config', 'add', 'demo', 'node'],
    ]) {
      expect(helpTarget(['--config=--help', ...args, ...literals])).toBeUndefined();
      expect(parseCliArguments(['--config=--help', ...args, ...literals])).toEqual({
        globalFlags: { '--config': '--help' },
        args: [...args, ...literals],
      });
    }
  });
});
