import type { ServerDefinition } from '../config.js';
import type { Runtime } from '../runtime.js';
import { CliUsageError } from './errors.js';
import { normalizeHttpUrl } from './http-utils.js';
import { chooseClosestIdentifier, renderIdentifierResolutionMessages } from './identifier-helpers.js';
import { yellowText } from './terminal.js';

export function isUnknownServerError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("Unknown MCP server '");
}

export function unknownServerError(runtime: Pick<Runtime, 'getDefinitions'>, name: string, error: unknown): unknown {
  if (!isUnknownServerError(error)) {
    return error;
  }
  const closest = chooseClosestIdentifier(
    name,
    runtime.getDefinitions().map((entry) => entry.name)
  );
  if (closest) {
    const { suggest } = renderIdentifierResolutionMessages({
      entity: 'server',
      attempted: name,
      resolution: { kind: 'suggest', value: closest.value },
    });
    if (suggest) {
      console.error(yellowText(suggest));
    }
  }
  return new CliUsageError(error.message, { cause: error });
}

export function requireServerDefinition(
  runtime: Pick<Runtime, 'getDefinition' | 'getDefinitions'>,
  name: string
): ServerDefinition {
  try {
    return runtime.getDefinition(name);
  } catch (error) {
    throw unknownServerError(runtime, name, error);
  }
}

export function findServerByHttpUrl(definitions: readonly ServerDefinition[], urlString: string): string | undefined {
  const normalizedTarget = normalizeHttpUrl(urlString);
  if (!normalizedTarget) {
    return undefined;
  }
  for (const definition of definitions) {
    if (definition.command.kind !== 'http') {
      continue;
    }
    const normalizedDefinitionUrl = normalizeHttpUrl(definition.command.url);
    if (!normalizedDefinitionUrl) {
      continue;
    }
    if (normalizedDefinitionUrl === normalizedTarget) {
      return definition.name;
    }
  }
  return undefined;
}
