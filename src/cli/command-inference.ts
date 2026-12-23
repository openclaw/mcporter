import type { ServerDefinition } from '../config.js';
import { looksLikeHttpUrl, splitHttpToolSelector } from './http-utils.js';
import { chooseClosestIdentifier, renderIdentifierResolutionMessages } from './identifier-helpers.js';
import { dimText, yellowText } from './terminal.js';

type CommandResult = { kind: 'command'; command: string; args: string[] } | { kind: 'abort'; exitCode: number };

export function inferSelectorCommand(token: string): 'list' | 'call' | undefined {
  if (splitHttpToolSelector(token)) return 'call';
  if (looksLikeHttpUrl(token)) return 'list';
  return /[.(]/.test(token) ? 'call' : undefined;
}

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
  const shorthand = inferSelectorCommand(token);
  if (shorthand) return { kind: 'command', command: shorthand, args: [token, ...args] };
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
