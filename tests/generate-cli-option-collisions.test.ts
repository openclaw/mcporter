import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { generateCli } from '../src/generate-cli.js';

const execFileAsync = promisify(execFile);

it('keeps colliding flags and Commander storage keys independent in a generated CLI', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-option-keys-'));
  const fixture = path.join(directory, 'server.mjs');
  const bundle = path.join(directory, 'cli.mjs');
  const properties = Object.fromEntries(
    ['Query', 'query', 'query_2', 'query3', 'no_cache', 'nocache', 'raw', 'raw_2', 'output', 'timeout', 'help'].map(
      (name) => [name, { type: name === 'timeout' ? 'integer' : 'string' }]
    )
  );
  const tools = [
    { name: 'echo', inputSchema: { type: 'object', properties, required: ['Query', 'query', 'raw'] } },
    {
      name: 'suffix',
      inputSchema: {
        type: 'object',
        properties: { help: { type: 'string' }, help_2: { type: 'string' } },
        required: ['help'],
      },
    },
    { name: 'plain', inputSchema: { type: 'object', properties: { help_2: { type: 'string' } } } },
  ];
  await fs.writeFile(
    fixture,
    `
import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === 'initialize') {
    result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'collision', version: '1' } };
  } else if (request.method === 'tools/list') {
    result = { tools: ${JSON.stringify(tools)} };
  } else {
    result = { content: [{ type: 'text', text: JSON.stringify(request.params.arguments) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});
`
  );
  try {
    await generateCli({
      serverRef: JSON.stringify({ name: 'collision', command: process.execPath, args: [fixture] }),
      runtime: 'node',
      bundler: 'rolldown',
      bundle,
      timeoutMs: 5_000,
    });
    const help = await execFileAsync(process.execPath, [bundle, 'echo', '--help'], { timeout: 10_000 });
    const helpAsValue = await execFileAsync(process.execPath, [bundle, 'echo', '--query', '--help']);
    expect(helpAsValue.stdout).toBe(help.stdout);
    await expect(execFileAsync(process.execPath, [bundle, 'echo', '--query-2=  '])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('--query-2'),
    });
    expect(help.stdout).toContain('--raw-3');
    expect(help.stdout).toContain('--raw-2');
    expect(help.stdout).toContain('--raw <json>');
    expect(help.stdout).toContain('--output-2');
    expect(help.stdout).toContain('--timeout-2');
    expect(help.stdout).toContain('--help-2');
    expect(help.stdout).toContain('-h, --help');
    await expect(
      execFileAsync(process.execPath, [bundle, 'echo', '--query', 'uppercase', '--query-4', 'lowercase'], {
        timeout: 10_000,
      })
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Missing required option: --raw-3') });
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        bundle,
        'echo',
        '--query',
        'uppercase',
        '--query-4',
        'lowercase',
        '--query-2',
        'suffix',
        '--query3',
        'natural',
        '--no-cache',
        'explicit',
        '--nocache',
        'plain',
        '--raw-3',
        'tool-value',
        '--raw-2',
        'natural-raw',
        '--output-2',
        'result.csv',
        '--timeout-2',
        '3500',
        '--help-2',
        'details',
        '--output',
        'json',
        '--timeout',
        '10000',
      ],
      { timeout: 10_000 }
    );
    expect(JSON.parse(stdout)).toEqual({
      Query: 'uppercase',
      query: 'lowercase',
      query_2: 'suffix',
      query3: 'natural',
      no_cache: 'explicit',
      nocache: 'plain',
      raw: 'tool-value',
      raw_2: 'natural-raw',
      output: 'result.csv',
      timeout: 3500,
      help: 'details',
    });
    const requiredArgs = [bundle, 'echo', '--query', 'uppercase', '--query-4', 'lowercase', '--raw-3', 'required-raw'];
    const absent = await execFileAsync(process.execPath, requiredArgs, { timeout: 10_000 });
    const expected = { Query: 'uppercase', query: 'lowercase', raw: 'required-raw' };
    expect(JSON.parse(absent.stdout)).toEqual(expected);
    const legacyHelp = await execFileAsync(process.execPath, [...requiredArgs, '--help=details'], { timeout: 10_000 });
    expect(JSON.parse(legacyHelp.stdout)).toEqual({ ...expected, help: 'details' });
    const suffix = await execFileAsync(process.execPath, [bundle, 'suffix', '--help=a=b', '--help-2', 'natural'], {
      timeout: 10_000,
    });
    expect(JSON.parse(suffix.stdout)).toEqual({ help: 'a=b', help_2: 'natural' });
    await expect(execFileAsync(process.execPath, [bundle, 'plain', '--help=details'])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("unknown option '--help=details'"),
    });
    const rawArgs = { Query: 'json-uppercase', query: 'json-lowercase', raw: 'json-raw', raw_2: 'json-natural' };
    const raw = await execFileAsync(process.execPath, [bundle, 'echo', '--raw', JSON.stringify(rawArgs)], {
      timeout: 10_000,
    });
    expect(JSON.parse(raw.stdout)).toEqual(rawArgs);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 30_000);
