import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { privateFixtureDirectory, removePrivateFixtureDirectory } from './helpers/private-directory.js';
import { ensureDistBuilt } from './helpers/dist.js';
import { stopFixtureChild } from './helpers/fixture-lifecycle.js';
import { budget } from './helpers/timing.js';

const CLI_ENTRY = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const testRequire = createRequire(import.meta.url);
const MCP_SERVER_MODULE = pathToFileURL(testRequire.resolve('@modelcontextprotocol/sdk/server/mcp.js')).href;
const STDIO_SERVER_MODULE = pathToFileURL(testRequire.resolve('@modelcontextprotocol/sdk/server/stdio.js')).href;
const ZOD_MODULE = pathToFileURL(testRequire.resolve('zod')).href;
const describeDaemon = process.platform === 'win32' ? describe.skip : describe;

async function readFileWithRetries(filePath: string, retries = 20, delayMs = 100): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw lastError ?? new Error(`Failed to read ${filePath}`);
}

async function runCli(
  args: string[],
  configPath: string,
  envOverrides: Record<string, string> = {}
): Promise<{ stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI_ENTRY, '--config', configPath, ...args],
      {
        env: {
          ...process.env,
          MCPORTER_DAEMON_DIR: path.dirname(configPath),
          MCPORTER_NO_FORCE_EXIT: '1',
          ...envOverrides,
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          const wrapped = new Error(`${error.message}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

function parseCliJson(output: string): { instanceId: string; count: number } {
  const trimmed = output.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Unable to locate JSON payload in CLI output:\n${output}`);
  }
  return JSON.parse(trimmed.slice(start, end + 1));
}

describeDaemon('daemon keep-alive integration', () => {
  it.each(['new', 'empty legacy', 'stopped legacy'])(
    'reuses stdio servers across mcporter invocations with %s directory state',
    async (directoryState) => {
      await ensureDistBuilt(CLI_ENTRY);
      const tempDir = await privateFixtureDirectory('mcp-e2e-');
      const scriptPath = path.join(tempDir, 'daemon-server.mjs');
      const configPath = path.join(tempDir, 'mcporter.daemon.json');
      const launchLogPath = path.join(tempDir, 'launches.log');

      const stdioServerSource = `import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { McpServer } from '${MCP_SERVER_MODULE}';
import { StdioServerTransport } from '${STDIO_SERVER_MODULE}';
import { z } from '${ZOD_MODULE}';

const instanceId = randomUUID();
let counter = 0;

if (process.env.MCPORTER_TEST_LAUNCH_LOG) {
  await fs.appendFile(process.env.MCPORTER_TEST_LAUNCH_LOG, instanceId + '\\n', 'utf8');
}

const server = new McpServer({ name: 'daemon-e2e', version: '1.0.0' });
server.registerTool('next_value', {
  title: 'Next value',
  description: 'Returns an incrementing counter along with the server instance id.',
  inputSchema: {},
  outputSchema: {
    instanceId: z.string(),
    count: z.number(),
  },
}, async () => {
  counter += 1;
  return {
    content: [{ type: 'text', text: JSON.stringify({ instanceId, count: counter }) }],
    structuredContent: { instanceId, count: counter },
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
await new Promise((resolve) => {
  transport.onclose = resolve;
});
`;

      await fs.writeFile(scriptPath, stdioServerSource, 'utf8');
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            mcpServers: {
              'daemon-e2e': {
                description: 'E2E daemon test server',
                command: 'node',
                args: [scriptPath],
                lifecycle: 'keep-alive',
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const logPath = path.join(tempDir, 'daemon.log');
      const cliEnv = {
        HOME: tempDir,
        XDG_CONFIG_HOME: path.join(tempDir, 'config'),
        XDG_STATE_HOME: path.join(tempDir, 'state'),
        MCPORTER_DAEMON_LOG: '1',
        MCPORTER_DAEMON_LOG_PATH: logPath,
        MCPORTER_DAEMON_LOG_SERVERS: 'daemon-e2e',
        MCPORTER_TEST_LAUNCH_LOG: launchLogPath,
      };
      const cli = (args: string[]) => runCli(args, configPath, cliEnv);

      try {
        if (directoryState !== 'new') {
          const directory = path.join(tempDir, 'daemon');
          await fs.mkdir(directory, { mode: 0o755 });
          await fs.chmod(directory, 0o755);
          if (directoryState === 'stopped legacy') {
            const stoppedPid = await new Promise<number>((resolve, reject) => {
              const stopped = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
              stopped.once('error', reject);
              stopped.once('exit', () => resolve(stopped.pid!));
            });
            await fs.writeFile(
              path.join(directory, 'daemon-abcdef.json'),
              JSON.stringify({ pid: stoppedPid, socketPath: path.join(directory, 'daemon-abcdef.sock') })
            );
          }
          await expect(cli(['daemon', 'start'])).rejects.toThrow('daemon migrate --stop-legacy --confirmed-drained');
          expect((await fs.stat(directory)).mode & 0o7777).toBe(0o755);
          expect((await cli(['daemon', 'migrate'])).stdout.trim()).toBe('[]');
          expect((await fs.stat(directory)).mode & 0o7777).toBe(0o755);
          await expect(cli(['daemon', 'migrate', '--stop-legacy'])).rejects.toThrow('--confirmed-drained');
          expect((await fs.stat(directory)).mode & 0o7777).toBe(0o755);
          await cli(['daemon', 'migrate', '--stop-legacy', '--confirmed-drained']);
          expect((await fs.stat(directory)).mode & 0o7777).toBe(0o700);
          await cli(['daemon', 'start']);
        }
        await cli(['daemon', 'stop']);

        await cli(['list', 'daemon-e2e', '--json']);
        await cli(['list', 'daemon-e2e', '--json']);

        const first = await cli(['call', 'daemon-e2e.next_value', '--output', 'json']);
        const firstResult = parseCliJson(first.stdout);
        expect(firstResult.count).toBe(1);
        expect((await fs.stat(path.join(tempDir, 'daemon'))).mode & 0o7777).toBe(0o700);
        expect((await fs.stat(path.join(tempDir, 'daemon', 'user.key'))).mode & 0o7777).toBe(0o600);
        expect((await fs.stat(path.join(tempDir, 'daemon', 'user.sock'))).mode & 0o7777).toBe(0o600);

        const second = await cli(['call', 'daemon-e2e.next_value', '--output', 'json']);
        const secondResult = parseCliJson(second.stdout);
        expect(secondResult.count).toBe(2);
        expect(secondResult.instanceId).toBe(firstResult.instanceId);

        const launchLog = await readFileWithRetries(launchLogPath);
        expect(launchLog.trim().split('\n')).toEqual([firstResult.instanceId]);

        const logContents = await readFileWithRetries(logPath);
        expect(logContents).toContain('listTools start');
        expect(logContents).toContain('listTools success');
        expect(logContents).toContain('callTool start');
        expect(logContents).toContain('callTool success');
      } finally {
        await cli(['daemon', 'stop']).catch(() => {});
        await removePrivateFixtureDirectory(tempDir).catch(() => {});
      }
    },
    budget(40_000)
  );

  it(
    'refuses duplicate binds when foreground starts race outside the client lock',
    async ({ onTestFinished }) => {
      await ensureDistBuilt(CLI_ENTRY);
      const tempDir = await privateFixtureDirectory('mcp-bind-');
      const scriptPath = path.join(tempDir, 'bind-server.mjs');
      const configPath = path.join(tempDir, 'mcporter.bind.json');

      const serverSource = `import { McpServer } from '${MCP_SERVER_MODULE}';
import { StdioServerTransport } from '${STDIO_SERVER_MODULE}';
const server = new McpServer({ name: 'bind-e2e', version: '1.0.0' });
server.registerTool('ping', { title: 'ping', description: 'ping', inputSchema: {} }, async () => ({
  content: [{ type: 'text', text: 'pong' }],
}));
await server.connect(new StdioServerTransport());
await new Promise(() => {});
`;
      await fs.writeFile(scriptPath, serverSource, 'utf8');
      await fs.writeFile(
        configPath,
        JSON.stringify({
          mcpServers: {
            'bind-e2e': {
              description: 'bind race server',
              command: 'node',
              args: [scriptPath],
              lifecycle: 'keep-alive',
            },
          },
        }),
        'utf8'
      );

      const children: ChildProcess[] = [];
      onTestFinished(async () => {
        await Promise.all(children.map((child) => stopFixtureChild(child)));
        await runCli(['daemon', 'stop'], configPath).catch(() => {});
        await removePrivateFixtureDirectory(tempDir).catch(() => {});
      });
      await runCli(['daemon', 'stop'], configPath).catch(() => {});
      const contenders = 4;
      const settled = Promise.withResolvers<void>();
      let exited = 0;
      for (let i = 0; i < contenders; i++) {
        const child = spawn(process.execPath, [CLI_ENTRY, '--config', configPath, 'daemon', 'start', '--foreground'], {
          env: { ...process.env, MCPORTER_DAEMON_DIR: tempDir, MCPORTER_NO_FORCE_EXIT: '1' },
          stdio: 'ignore',
        });
        children.push(child);
        child.once('error', settled.reject);
        child.once('exit', () => {
          if (++exited === contenders - 1) settled.resolve();
        });
      }
      await settled.promise;
      const { stdout } = await runCli(['daemon', 'status', '--json'], configPath);
      const alive = children.filter((child) => child.exitCode === null && child.signalCode === null);
      expect(alive.map((child) => child.pid)).toEqual([JSON.parse(stdout).pid]);
    },
    budget(40_000)
  );
});
