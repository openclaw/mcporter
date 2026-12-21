import { resolveEnvPlaceholders } from '../env.js';

const ENV_PLACEHOLDER_PATTERN = /\$\{(?:env:[^}]*|[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?)\}/;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function resolveCommandArgument(value: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!value || !value.includes('$')) {
    return value;
  }
  const needsInterpolation = value.startsWith('$env:') || ENV_PLACEHOLDER_PATTERN.test(value);
  if (!needsInterpolation) {
    return value;
  }
  return resolveEnvPlaceholders(value, env);
}

export function resolveCommandArguments(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  return args.map((arg) => resolveCommandArgument(arg, env));
}

export function normalizeTimeout(raw?: number): number | undefined {
  if (raw == null || !Number.isFinite(raw)) {
    return undefined;
  }
  const coerced = Math.trunc(raw);
  return coerced > 0 ? Math.min(coerced, MAX_TIMER_DELAY_MS) : undefined;
}

export function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const delayMs = Number.isFinite(timeoutMs)
      ? Math.min(Math.max(Math.trunc(timeoutMs), 1), MAX_TIMER_DELAY_MS)
      : MAX_TIMER_DELAY_MS;
    const cancelTimeout = scheduleDeadline(() => {
      reject(new Error('Timeout'));
    }, delayMs);
    promise.then(
      (value) => {
        cancelTimeout();
        resolve(value);
      },
      (error) => {
        cancelTimeout();
        reject(error);
      }
    );
  });
}

// Recheck long deadlines in progressively smaller steps without rounding down to zero.
const TIMER_STEPS_MS = [86_400_000, 3_600_000, 60_000, 1_000, 100, 10];

function scheduleDeadline(callback: () => void, delayMs: number): () => void {
  const deadline = performance.now() + delayMs;
  let timer: NodeJS.Timeout | undefined;
  let cancelled = false;

  const scheduleNext = (): void => {
    if (cancelled) return;
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      callback();
    } else {
      const step = TIMER_STEPS_MS.find((delay) => delay < remainingMs) ?? 1;
      timer = setTimeout(scheduleNext, step);
    }
  };

  scheduleNext();
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}
