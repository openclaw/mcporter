const LOG_LEVEL_ORDER = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
} as const;

export type LogLevel = keyof typeof LOG_LEVEL_ORDER;

const LOG_LEVEL_ALIASES: Record<string, LogLevel> = {
  warning: 'warn',
  verbose: 'debug',
};

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
  debug?(message: string): void;
}

export function parseLogLevel(value: string | undefined, defaultLevel: LogLevel = 'warn'): LogLevel {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return defaultLevel;
  }
  const alias = LOG_LEVEL_ALIASES[normalized];
  const candidate = alias ?? (normalized in LOG_LEVEL_ORDER ? (normalized as LogLevel) : undefined);
  if (!candidate) {
    const allowed = [...Object.keys(LOG_LEVEL_ORDER), ...Object.keys(LOG_LEVEL_ALIASES)].join(', ');
    throw new Error(`Invalid log level '${value}'. Expected one of: ${allowed}.`);
  }
  return candidate;
}

export function resolveLogLevelFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  defaultLevel: LogLevel = 'warn'
): LogLevel {
  try {
    return parseLogLevel(env.MCPORTER_LOG_LEVEL, defaultLevel);
  } catch (error) {
    const raw = env.MCPORTER_LOG_LEVEL;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[mcporter] Ignoring invalid MCPORTER_LOG_LEVEL value '${raw ?? ''}': ${message}`);
    return defaultLevel;
  }
}

export function createPrefixedConsoleLogger(prefix: string, level: LogLevel): Logger {
  const threshold = LOG_LEVEL_ORDER[parseLogLevel(level)];
  const format = (message: string) => `[${prefix}] ${message}`;
  return {
    debug(message) {
      if (LOG_LEVEL_ORDER.debug >= threshold) {
        console.debug(format(message));
      }
    },
    info(message) {
      if (LOG_LEVEL_ORDER.info >= threshold) {
        console.log(format(message));
      }
    },
    warn(message) {
      if (LOG_LEVEL_ORDER.warn >= threshold) {
        console.warn(format(message));
      }
    },
    error(message, error) {
      if (LOG_LEVEL_ORDER.error >= threshold) {
        console.error(format(message));
        if (error) {
          console.error(error);
        }
      }
    },
  };
}
