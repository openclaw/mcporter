import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import {
  ensurePrivateRecordingDir,
  PRIVATE_RECORDING_FILE_MODE,
  resolveRecordingConfigPath,
  resolveRecordingPath,
} from '../runtime/record-transport.js';
import { CliUsageError } from './errors.js';

type Mode = 'record' | 'replay';

function usage(mode: Mode): string {
  return `Usage: mcporter ${mode} <session-name> [--server <name>] [-- <command-to-run>]`;
}

export function printRecordReplayHelp(mode: Mode): void {
  const record = mode === 'record';
  console.log(`${usage(mode)}

${record ? 'Capture' : 'Replay'} MCP JSON-RPC traffic ${record ? 'to' : 'from'} ~/.mcporter/recordings/<session-name>.ndjson.

Flags:
  --server <name>  Restrict ${record ? 'recording' : 'replay'} to one configured server.`);
}

export function parseSessionCommandArgs(mode: Mode, args: readonly string[]) {
  const separator = args.indexOf('--');
  const tokens = separator === -1 ? args : args.slice(0, separator);
  const command = separator === -1 ? [] : args.slice(separator + 1);
  let server: string | undefined;
  const remaining: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token === '--server' || token.startsWith('--server=')) {
      server = token === '--server' ? tokens[++index] : token.slice('--server='.length);
      if (!server) throw new CliUsageError("Flag '--server' requires a server name.");
    } else if (token.startsWith('-')) {
      throw new CliUsageError(`Unknown ${mode} flag '${token}'.`);
    } else {
      remaining.push(token);
    }
  }
  const [sessionName, extra] = remaining;
  if (!sessionName) throw new CliUsageError(usage(mode));
  if (extra) throw new CliUsageError(`Unexpected ${mode} argument '${extra}'. Put commands after '--'.`);
  return { sessionName, server, command };
}

export async function handleRecordReplayCli(mode: Mode, args: readonly string[]): Promise<void> {
  const { sessionName, server, command } = parseSessionCommandArgs(mode, args);
  const recordingPath = resolveRecordingPath(sessionName);
  const prefix = mode === 'record' ? 'MCPORTER_RECORD' : 'MCPORTER_REPLAY';
  const env = {
    [prefix]: sessionName,
    ...(server ? { [`${prefix}_SERVER`]: server } : {}),
    MCPORTER_DISABLE_KEEPALIVE: '*',
  };
  if (command.length) {
    const childEnv = { ...process.env };
    // A parent session, including its optional server filter, must not leak into the child.
    delete childEnv.MCPORTER_RECORD;
    delete childEnv.MCPORTER_RECORD_SERVER;
    delete childEnv.MCPORTER_REPLAY;
    delete childEnv.MCPORTER_REPLAY_SERVER;
    await runCommand(command, { ...childEnv, ...env });
    return;
  }

  const configPath = resolveRecordingConfigPath(sessionName);
  const config = { session: sessionName, server, mode, [`${mode}Path`]: recordingPath, env };
  await ensurePrivateRecordingDir(configPath);
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: PRIVATE_RECORDING_FILE_MODE });
  await fs.chmod(configPath, PRIVATE_RECORDING_FILE_MODE);

  console.log(`${mode === 'record' ? 'Recording' : 'Replay'} configuration written to ${configPath}`);
  const instructions = Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join(' and ');
  console.log(`Set ${instructions} before the next mcporter call to ${mode} ${recordingPath}.`);
}

async function runCommand([command, ...args]: string[], env: NodeJS.ProcessEnv): Promise<void> {
  if (!command) return;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`Command '${command}' exited from signal ${signal}.`));
        return;
      }
      process.exitCode = code ?? 0;
      resolve();
    });
  });
}
