import { CliUsageError } from '../errors.js';

export function validateToolSelection(
  includeTools: readonly string[] | undefined,
  excludeTools: readonly string[] | undefined,
  mutuallyExclusiveMessage: string
): void {
  if (includeTools && excludeTools) {
    throw new CliUsageError(mutuallyExclusiveMessage);
  }
  if (includeTools && includeTools.length === 0) {
    throw new CliUsageError('--include-tools requires at least one tool name.');
  }
  if (excludeTools && excludeTools.length === 0) {
    throw new CliUsageError('--exclude-tools requires at least one tool name.');
  }
}
