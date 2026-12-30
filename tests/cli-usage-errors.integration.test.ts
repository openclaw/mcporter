import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureDistBuilt } from './helpers/dist.js';
import { budget } from './helpers/timing.js';

const CLI_ENTRY = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const runNode = promisify(execFile);

describe('mcporter usage errors', () => {
  let tempDir: string;
  const fixture = fileURLToPath(new URL('./fixtures/stdio-emit-ts-server.mjs', import.meta.url));
  const stdio = ['--stdio', JSON.stringify(process.execPath), '--stdio-arg', fixture];
  const query = '- first item\n- second item';

  beforeAll(async () => {
    await ensureDistBuilt(CLI_ENTRY);
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-usage-errors-'));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it.each([
    ['named', ['fixture.search', '--query', query, '--limit', '-33.8']],
    ['positional', ['fixture.search', query, '-33.8']],
    ['expression', ['--server', 'fixture', `search(query: ${JSON.stringify(query)})`, '-33.8']],
    ['explicit tool', [...stdio, '--tool', 'search', query, '-33.8']],
    ['named first', [...stdio, 'query=' + query, 'search', '-33.8']],
    ['server hint', [...stdio, 'demo', 'search', 'query=' + query, '-33.8']],
    ['positional first', [...stdio, query, 'search', '-33.8']],
  ] as const)(
    'delivers dash-leading text and a negative number to a real stdio tool (%s)',
    async (name, args) => {
      const config = path.join(tempDir, name + '.json');
      await fs.writeFile(
        config,
        JSON.stringify({
          imports: [],
          mcpServers: { fixture: { command: process.execPath, args: [fixture], protocolVersion: 'legacy' } },
        })
      );
      const { stdout } = await runNode(process.execPath, [CLI_ENTRY, '--config', config, 'call', ...args], {
        cwd: tempDir,
        encoding: 'utf8',
        timeout: budget(15_000),
        env: {
          ...process.env,
          HOME: tempDir,
          USERPROFILE: tempDir,
          MCPORTER_DAEMON_DIR: tempDir,
          MCPORTER_NO_FORCE_EXIT: '1',
          // Ad hoc --stdio calls probe the legacy fixture before falling back to initialize.
          MCPORTER_STDIO_PROBE_TIMEOUT_MS: String(budget(1_000)),
        },
      });
      expect(JSON.parse(stdout).received).toMatchObject({ query, limit: -33.8 });
    },
    budget(20_000)
  );

  it('looks up and removes a literal dash-leading name only after the separator', async () => {
    const config = path.join(tempDir, 'literal.json');
    const original = JSON.stringify({ imports: [], mcpServers: { '--help': { command: 'fixture' } } });
    await fs.writeFile(config, original);
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [CLI_ENTRY, '--config=' + config, 'config', ...args], {
        cwd: tempDir,
        encoding: 'utf8',
        env: { HOME: tempDir, USERPROFILE: tempDir, MCPORTER_DAEMON_DIR: tempDir },
      });
    expect(run('remove', '--help').status).toBe(0);
    expect(await fs.readFile(config, 'utf8')).toBe(original);
    expect(JSON.parse(run('get', '--json', '--', '--help').stdout).name).toBe('--help');
    expect(run('remove', '--', '--help').status).toBe(0);
    expect(JSON.parse(await fs.readFile(config, 'utf8')).mcpServers).toEqual({});
  });

  it.each([
    { args: ['--config', '', 'config', 'remove', 'demo'], code: 1 },
    { args: ['config', 'remove', 'demo', '--config='], code: 1 },
    { args: ['config', 'add', 'svc', 'https://example.invalid', '--config', '--help'], code: 0, help: 'add' },
    { args: ['config', 'remove', 'svc', '--config', '--help'], code: 0, help: 'remove' },
  ])('leaves config files untouched for $args', async ({ args, code, help }) => {
    const cwd = await fs.mkdtemp(path.join(tempDir, 'project-'));
    const config = path.join(cwd, 'config', 'mcporter.json');
    const decoy = path.join(cwd, '--help');
    const original = JSON.stringify({
      imports: [],
      mcpServers: { demo: { command: 'fixture' }, svc: { command: 'fixture' } },
    });
    await fs.mkdir(path.dirname(config));
    await fs.writeFile(config, original);
    if (help === 'remove') await fs.writeFile(decoy, original);

    const result = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      encoding: 'utf8',
      env: { HOME: cwd, USERPROFILE: cwd, MCPORTER_DAEMON_DIR: cwd },
    });

    expect(await fs.readFile(config, 'utf8')).toBe(original);
    if (help === 'remove') expect(await fs.readFile(decoy, 'utf8')).toBe(original);
    else await expect(fs.stat(decoy)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result.status).toBe(code);
    if (help) expect(result.stdout).toContain(`mcporter config ${help}`);
    else expect(result.stderr).toContain('--config');
  });

  it.each([
    [['resource'], 'Usage: mcporter resource <server> [uri]'],
    [['inspect-cli'], 'Usage: mcporter inspect-cli <artifact> [--json]'],
    [['inspect-cli', './missing-cli.js'], 'CLI artifact not found: ./missing-cli.js'],
    [['generate-cli', '--from', './missing-cli.js'], 'CLI artifact not found: ./missing-cli.js'],
    [['auth', '--browser', 'x', 'linear'], "--browser must be 'none' when provided to mcporter auth."],
    [['list', '--output', 'bogus'], '--output format must be one of: auto, text, markdown, json, raw.'],
    [['list', '--brief'], 'Usage: mcporter list <server>'],
    [['list', '--stdio'], "Flag '--stdio' requires a value."],
    [['list', '--http-url', 'ftp://example.com'], "Unsupported protocol 'ftp:' for --http-url."],
    [['serve', '--http'], "Flag '--http' requires a port."],
    [['record'], 'Usage: mcporter record <session-name> [--server <name>] [-- <command-to-run>]'],
    [['generate-cli', 'demo', '--bundler', 'x'], "--bundler must be 'rolldown' or 'bun'."],
    [['generate-cli', 'demo', '--runtime', 'x'], "--runtime must be 'node' or 'bun'."],
    [['generate-cli'], 'Usage: mcporter generate-cli <server | command | url> or --from <artifact>'],
    [
      ['generate-cli', '--from', 'cli.js', '--name', 'demo'],
      '--from cannot be combined with --command/--description/--name.',
    ],
    [
      ['generate-cli', 'demo', '--include-tools', 'a', '--exclude-tools', 'b'],
      '--include-tools and --exclude-tools cannot be used together.',
    ],
    [['--config'], "Flag '--config' requires a value."],
  ])(
    'prints %j once without a stack trace',
    async (args, message) => {
      const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [CLI_ENTRY, ...args],
          { cwd: tempDir, env: { ...process.env, HOME: tempDir, USERPROFILE: tempDir } },
          (error, _stdout, errorOutput) => {
            resolve({ code: typeof error?.code === 'number' ? error.code : 0, stderr: errorOutput });
          }
        );
      });
      expect(code).toBe(1);
      const flag = message.match(/^Flag '(--[a-z-]+)' requires/)?.[1];
      const hint = flag ? ` Use ${flag}=<value> to pass a literal flag.` : '';
      expect(stderr.trim()).toBe(`[mcporter] ${message}${hint}`);
    },
    budget(20_000)
  );

  it.each([
    ['call', ['call', 'fixtre.search', 'query=x']],
    ['call with a positional argument', ['call', 'fixtre.search', 'x']],
    ['call without a tool', ['call', 'fixtre']],
    ['call with a long tool flag', ['call', 'fixtre.search', '--query=x']],
    ['call with a number that needs the schema', ['call', 'fixtre.search', 'query=9007199254740993']],
    ['resource', ['resource', 'fixtre']],
    ['emit-ts', ['emit-ts', 'fixtre', '--out', 'out.d.ts']],
    ['generate-cli', ['generate-cli', 'fixtre', '--output', 'out.ts']],
    ['vault set', ['vault', 'set', 'fixtre', '--tokens-file', 'tokens.json']],
    ['vault clear', ['vault', 'clear', 'fixtre']],
  ])('suggests the configured server and prints one line for %s', async (_name, args) => {
    const config = path.join(tempDir, 'typo.json');
    await fs.writeFile(
      config,
      JSON.stringify({ imports: [], mcpServers: { fixture: { command: process.execPath, args: [fixture] } } })
    );
    const result = spawnSync(process.execPath, [CLI_ENTRY, '--config', config, ...args], {
      cwd: tempDir,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', HOME: tempDir, USERPROFILE: tempDir, MCPORTER_DAEMON_DIR: tempDir },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    const [hint, message, ...rest] = result.stderr.trim().split('\n');
    expect(hint).toBe('[mcporter] Did you mean fixture?');
    expect(message).toMatch(/^\[mcporter\] Unknown MCP server 'fixtre'\./);
    expect(rest).toEqual([]);
  });

  it('does not report a mistyped server as offline when its name contains timeout', async () => {
    const config = path.join(tempDir, 'typo-timeout.json');
    await fs.writeFile(config, JSON.stringify({ imports: [], mcpServers: { timeouts: { command: 'fixture' } } }));
    const result = spawnSync(process.execPath, [CLI_ENTRY, '--config', config, 'call', 'timeout.search', 'query=x'], {
      cwd: tempDir,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', HOME: tempDir, USERPROFILE: tempDir, MCPORTER_DAEMON_DIR: tempDir },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim().split('\n')).toEqual([
      '[mcporter] Did you mean timeouts?',
      "[mcporter] Unknown MCP server 'timeout'.",
    ]);
  });

  it.each([
    ['json', ['call', 'timeout.search', 'query=x']],
    ['raw', ['call', 'timeout.search', '--query=x']],
    ['json', ['resource', 'timeout']],
  ])('does not report an unknown server as offline with --output %s for %j', async (output, args) => {
    const config = path.join(tempDir, 'typo-timeout-json.json');
    await fs.writeFile(config, JSON.stringify({ imports: [], mcpServers: { timeouts: { command: 'fixture' } } }));
    const result = spawnSync(process.execPath, [CLI_ENTRY, '--config', config, ...args, '--output', output], {
      cwd: tempDir,
      encoding: 'utf8',
      env: { ...process.env, HOME: tempDir, USERPROFILE: tempDir, MCPORTER_DAEMON_DIR: tempDir },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({ server: 'timeout', issue: { kind: 'other' } });
  });

  it.each([
    ['json', 'query=x'],
    ['raw', 'query=x'],
    ['json', 'x'],
    ['json', '--query=x'],
    ['json', 'query=9007199254740993'],
  ])('prints the error object for an unknown server with --output %s and %s', async (output, argument) => {
    const config = path.join(tempDir, 'typo-json.json');
    await fs.writeFile(config, JSON.stringify({ imports: [], mcpServers: { fixture: { command: 'fixture' } } }));
    const result = spawnSync(
      process.execPath,
      [CLI_ENTRY, '--config', config, 'call', 'fixtre.search', argument, '--output', output],
      {
        cwd: tempDir,
        encoding: 'utf8',
        env: { ...process.env, HOME: tempDir, USERPROFILE: tempDir, MCPORTER_DAEMON_DIR: tempDir },
      }
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      server: 'fixtre',
      tool: 'search',
      error: "Unknown MCP server 'fixtre'.",
    });
  });
});
