import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadServerDefinitions } from '../src/config.js';

describe('command string parsing', () => {
  let rootDir: string;
  let configPath: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-command-'));
    configPath = path.join(rootDir, 'config', 'mcporter.json');
    await fs.mkdir(path.dirname(configPath));
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  async function loadCommand(command: string) {
    await fs.writeFile(configPath, JSON.stringify({ imports: [], mcpServers: { echo: { command } } }));
    const servers = await loadServerDefinitions({ configPath, rootDir });
    expect(servers).toHaveLength(1);
    expect(servers[0]?.source).toEqual({ kind: 'local', path: configPath });
    return servers[0]?.command;
  }

  it.each([
    { command: 'npx -y xcodebuildmcp@latest', executable: 'npx', args: ['-y', 'xcodebuildmcp@latest'] },
    { command: `bash -lc "echo 'hello world'"`, executable: 'bash', args: ['-lc', "echo 'hello world'"] },
    {
      command: String.raw`"C:\Program Files\app\server.exe" "two words"`,
      executable: String.raw`C:\Program Files\app\server.exe`,
      args: ['two words'],
    },
    {
      command: String.raw`node "C:\srv\index.js" '\\host\share'`,
      args: [String.raw`C:\srv\index.js`, String.raw`\\host\share`],
    },
    {
      command: String.raw`"\\host\share\app.exe" "\\host\data\a b" "\\" "\\\\host\\data"`,
      executable: String.raw`\\host\share\app.exe`,
      args: [String.raw`\\host\data\a b`, '\\', String.raw`\\host\data`],
    },
    {
      command: String.raw`node "say \"hi\"" "a\\b" "\$HOME" plain\ value`,
      args: ['say "hi"', String.raw`a\b`, '$HOME', 'plain value'],
    },
    { command: String.raw`node 'it\'s ready' tail`, args: ["it's ready", 'tail'] },
    { command: String.raw`node "\\d+\\s+"`, args: [String.raw`\d+\s+`] },
    {
      command: String.raw`node "scripts\/server.js" 'two\ words' "C:\srv\index.js"`,
      args: ['scripts/server.js', 'two words', String.raw`C:\srv\index.js`],
    },
    {
      command: String.raw`node "\\w+\$" '\\d+' '\\d+\\s+' '\\'`,
      args: [String.raw`\w+$`, String.raw`\d+`, String.raw`\d+\s+`, '\\'],
    },
    { command: 'node --label "" after', args: ['--label', '', 'after'] },
    { command: "node '' first", args: ['', 'first'] },
    { command: 'node first ""', args: ['first', ''] },
    { command: "node first ''", args: ['first', ''] },
    { command: `node "" '' ""`, args: ['', '', ''] },
    { command: 'node  ""   after  ', args: ['', 'after'] },
    { command: `node pre""fix ''"value"`, args: ['prefix', 'value'] },
    { command: `node ' ' ""`, args: [' ', ''] },
  ])('preserves argument boundaries in $command', async ({ command, executable = 'node', args }) => {
    expect(await loadCommand(command)).toMatchObject({ kind: 'stdio', command: executable, args });
  });

  it.each(['Application Bundle.app/server', 'bin\\server.exe'])(
    'preserves an existing executable path with padding around %s',
    async (relative) => {
      const executable = path.join(rootDir, relative);
      await fs.mkdir(path.dirname(executable), { recursive: true });
      await fs.writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      expect(await loadCommand(`  ${executable} `)).toMatchObject({ kind: 'stdio', command: executable, args: [] });
    }
  );

  it('does not resolve an unquoted relative path against the config directory', async () => {
    const command = String.raw`./bin/ser\ver`;
    const file = path.join(path.dirname(configPath), command);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '');
    expect(await loadCommand(command)).toMatchObject({ kind: 'stdio', command: './bin/server', args: [] });
  });

  it('rejects an empty quoted executable instead of promoting an argument', async () => {
    await expect(loadCommand('"" node')).rejects.toThrow(
      "Server 'echo' is missing a baseUrl/url or command definition"
    );
  });
});
