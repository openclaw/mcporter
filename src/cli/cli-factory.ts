import { parseLogLevel } from '../logging.js';
import type { FlagMap } from './flag-utils.js';
import { getActiveLogger, getActiveLogLevel, logError, setLogLevel } from './logger-context.js';
import { parsePositiveInteger } from './timeouts.js';

export interface GlobalCliContext {
  readonly runtimeOptions: {
    rootDir?: string;
    logger: ReturnType<typeof getActiveLogger>;
    oauthTimeoutMs?: number;
  };
}

export function buildGlobalContext(globalFlags: FlagMap): GlobalCliContext | { exit: true; code: number } {
  if (globalFlags['--log-level']) {
    try {
      const parsedLevel = parseLogLevel(globalFlags['--log-level'], getActiveLogLevel());
      setLogLevel(parsedLevel);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logError(message, error instanceof Error ? error : undefined);
      return { exit: true, code: 1 };
    }
  }

  let oauthTimeoutOverride: number | undefined;
  if (globalFlags['--oauth-timeout']) {
    const parsed = parsePositiveInteger(globalFlags['--oauth-timeout']);
    if (parsed === undefined) {
      logError("Flag '--oauth-timeout' must be a positive integer (milliseconds).");
      return { exit: true, code: 1 };
    }
    oauthTimeoutOverride = parsed;
  }

  const runtimeOptions = {
    rootDir: globalFlags['--root'],
    logger: getActiveLogger(),
    oauthTimeoutMs: oauthTimeoutOverride,
  };

  return { runtimeOptions };
}
