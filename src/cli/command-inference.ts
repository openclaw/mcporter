import type { ServerDefinition } from '../config.js';
import { looksLikeHttpUrl, splitHttpToolSelector } from './http-utils.js';
import { chooseClosestIdentifier, renderIdentifierResolutionMessages } from './identifier-helpers.js';
import { dimText, yellowText } from './terminal.js';

type CommandResult = { kind: 'command'; command: string; args: string[] } | { kind: 'abort'; exitCode: number };

const CALL_TOKEN_PATTERN = /[.(]/;

export function inferCommandRouting(
  token: string,
  args: string[],
  definitions: readonly ServerDefinition[]
): CommandResult {
  if (token === 'describe' || token === 'list-tools') {
    return { kind: 'command', command: 'list', args };
  }
  if (!token || ['list', 'call', 'auth', 'vault', 'resource', 'resources'].includes(token)) {
    return { kind: 'command', command: token, args };
  }
  if (splitHttpToolSelector(token)) {
    return { kind: 'command', command: 'call', args: [token, ...args] };
  }
  if (looksLikeHttpUrl(token)) {
    return { kind: 'command', command: 'list', args: [token, ...args] };
  }
  if (CALL_TOKEN_PATTERN.test(token)) {
    return { kind: 'command', command: 'call', args: [token, ...args] };
  }
  const serverNames = definitions.map((entry) => entry.name);
  if (serverNames.includes(token)) {
    return { kind: 'command', command: 'list', args: [token, ...args] };
  }

  const resolution = chooseClosestIdentifier(token, serverNames);
  if (!resolution) {
    return { kind: 'command', command: token, args };
  }

  const messages = renderIdentifierResolutionMessages({
    entity: 'server',
    attempted: token,
    resolution,
  });

  if (resolution.kind === 'auto' && messages.auto) {
    console.log(dimText(messages.auto));
    return { kind: 'command', command: 'list', args: [resolution.value, ...args] };
  }

  if (messages.suggest) {
    console.error(yellowText(messages.suggest));
  }
  console.error(`Unknown MCP server '${token}'.`);
  return { kind: 'abort', exitCode: 1 };
}
