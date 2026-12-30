import { analyzeConnectionError } from '../error-classifier.js';
import { wrapCallResult } from '../result-utils.js';
import type { Runtime } from '../runtime.js';
import { buildConnectionIssueEnvelope, formatErrorMessage } from './json-output.js';
import { consumeOutputFormat } from './output-format.js';
import { printCallOutput } from './output-utils.js';
import { CliUsageError } from './errors.js';
import { consumeMatchingTokens } from './flag-utils.js';
import { formatHelpRows } from './help-rows.js';
import { unknownServerError } from './server-lookup.js';

export async function handleResource(runtime: Runtime, args: string[]): Promise<void> {
  const output = consumeOutputFormat(args, { jsonShortcutFlag: '--json' });
  const disableOAuth = consumeMatchingTokens(args, (token) => token === '--no-oauth');
  const separator = args.indexOf('--');
  if (separator !== -1) args.splice(separator, 1);
  const server = args.shift();
  if (!server) {
    throw new CliUsageError('Missing server name. Usage: mcporter resource <server> [uri]');
  }
  const uri = args.shift();
  if (args.length > 0) {
    throw new CliUsageError(`Unexpected resource arguments: ${args.join(' ')}`);
  }

  let result: unknown;
  try {
    if (!disableOAuth) {
      result = uri ? await runtime.readResource(server, uri) : await runtime.listResources(server);
    } else {
      const connectOptions = { disableOAuth };
      result = uri
        ? await runtime.readResource(server, uri, connectOptions)
        : await runtime.listResources(server, connectOptions);
    }
  } catch (error) {
    const issue = analyzeConnectionError(error);
    if (output === 'json' || output === 'raw') {
      console.log(JSON.stringify(buildConnectionIssueEnvelope({ server, error, issue }), null, 2));
    } else {
      console.error(`[mcporter] ${formatErrorMessage(unknownServerError(runtime, server, error))}`);
    }
    process.exitCode = 1;
    return;
  }
  const { callResult } = wrapCallResult(result);
  printCallOutput(callResult, result, output);
}

export function printResourceHelp(): void {
  console.error(
    [
      'Usage: mcporter resource <server> [uri] [flags]',
      '',
      'Without a URI, lists resources exposed by the server.',
      'With a URI, reads that MCP resource and prints text/markdown/json content when possible.',
      '',
      'Flags:',
      ...formatHelpRows([
        ['--output auto|text|markdown|json|raw', 'Choose output rendering.'],
        ['--json', 'Shortcut for --output json.'],
        ['--raw', 'Shortcut for --output raw.'],
        ['--no-oauth', 'Never start OAuth; use cached tokens only.'],
      ]),
      '',
      'Examples:',
      '  mcporter resource docs',
      '  mcporter resource docs file:///repo/README.md',
      '  mcporter resource docs greeting://Peter --output text',
    ].join('\n')
  );
}
