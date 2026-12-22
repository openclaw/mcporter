import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { helpTarget, parseCliArguments } from '../src/cli/arguments.js';
import { CALL_TARGET_FLAGS, COMMAND_OPTIONS, GLOBAL_FLAGS } from '../src/cli/command-options.js';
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
      if (!toggle) invalid.push([flag, ''], [flag, ' \t '], [flag, '-x']);
      if (!toggle && !optional) invalid.push([flag], [flag, '--config', 'other.json']);
      for (const suffix of invalid) {
        await expect(runCli([...prefix, ...suffix])).rejects.toMatchObject({
          name: 'CliUsageError',
          message: expect.stringContaining(flag),
        });
      }
      for (const help of ['--help', '-h']) {
        output.length = 0;
        await runCli([...prefix, 'fixture', flag, help]);
        expect(output.join('\n')).toContain(`mcporter ${command}`);
        expect(process.exitCode).toBe(0);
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
    ['config', 'add', 'demo'],
    ['config', 'add', 'demo', '--command=node', '--args', '-'],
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
    ['call', 'demo.', '--http-url=https://example.invalid/mcp'],
    ['call', '--server=demo', '.tool'],
    ['call', '--stdio=node', 'demo.'],
    ['demo.   '],
    ['call', 'My Server.()'],
    ['call', '()'],
    ['call', 'echo()'],
    ['call', '--server', 'demo', ' ()'],
    ['call', '.tool'],
    ['call', 'demo.echo', '-x'],
    ['demo.echo', '-1'],
    ['call', 'demo.echo', 'text:'],
    ['call', 'demo.echo', 'display name:', '--config', 'cfg.json', 'Alice'],
    ['call', 'display name:', '--config', 'cfg.json', 'Alice', '--server', 'demo', '--tool', 'echo'],
    ['call', 'text:', '--server', 'demo', '--tool', 'echo'],
    ['list', '--stdio', '""'],
    ['call', "--stdio='' node", '--tool=echo'],
    ['generate-cli', '--command', '"  " server'],
    ['config', 'add', 'svc', '"" server'],
    ['call', 'demo.echo', 'text:', '-x'],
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
    ['list-tools', '--timeout', ''],
    ['resources', 'demo', '   '],
    ['daemon', 'restart', '--log-file', '--log'],
    ['call', '--server', '--config', 'other', 'demo'],
  ])('stops before discovery for %j', async (...tokens) => {
    await expect(runCli(tokens)).rejects.toThrow(CliUsageError);
  });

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

  it('reserves a separate dash for call JSON stdin', async () => {
    for (const flag of ['--args', '--params', '--json']) {
      const args = ['call', 'demo.echo', flag, '-'];
      expect(parseCliArguments(args).args).toEqual(args);
      const program = new Command();
      program.command('echo').option(`${flag} <value>`);
      await expect(runGeneratedCli(program, ['echo', flag, '-'])).rejects.toThrow(CliUsageError);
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
