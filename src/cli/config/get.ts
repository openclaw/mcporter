import { loadServerDefinitions } from '../../config.js';
import { consumeMatchingTokens, takeTarget } from '../flag-utils.js';
import { terminalLiteral } from '../../terminal-text.js';
import { CliUsageError } from '../errors.js';
import { printServerSummary, serializeDefinition } from './render.js';
import { resolveServerDefinition } from './shared.js';
import type { ConfigCliOptions } from './types.js';

export async function handleGetCommand(options: ConfigCliOptions, args: string[]): Promise<void> {
  const json = consumeMatchingTokens(args, (token) => token === '--json');
  const name = takeTarget(args);
  if (!name) {
    throw new CliUsageError('Usage: mcporter config get <name>');
  }
  const servers = await loadServerDefinitions(options.loadOptions);
  const target = resolveServerDefinition(name, servers);
  if (json) {
    console.log(JSON.stringify(serializeDefinition(target), null, 2));
    return;
  }
  printServerSummary(target);
  if (target.command.kind === 'http' && target.command.headers && Object.keys(target.command.headers).length > 0) {
    console.log('  Headers:');
    for (const [key, value] of Object.entries(target.command.headers)) {
      console.log(`    ${key}: ${value}`);
    }
  }
  if (target.httpHeaders) {
    console.log('  HTTP headers (literal):');
    for (const [key, value] of Object.entries(target.httpHeaders)) {
      console.log(`    ${terminalLiteral(key)}: ${terminalLiteral(value)}`);
    }
  }
  if (target.envHttpHeaders) {
    console.log('  HTTP headers (from env):');
    for (const [key, variable] of Object.entries(target.envHttpHeaders)) {
      console.log(`    ${terminalLiteral(key)}: ${terminalLiteral(variable)}`);
    }
  }
  if (target.env && Object.keys(target.env).length > 0) {
    console.log('  Env:');
    for (const [key, value] of Object.entries(target.env)) {
      console.log(`    ${key}=${value}`);
    }
  }
}
