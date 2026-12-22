import { afterEach, describe, expect, it, vi } from 'vitest';
import { CliUsageError } from '../src/cli/errors.js';
import { consumeTimeoutFlag, resolveCallTimeout, resolveListTimeout } from '../src/cli/timeouts.js';

describe('CLI timeout parsing', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('accepts positive integer millisecond values', () => {
    vi.stubEnv('MCPORTER_CALL_TIMEOUT', '2500');
    expect(resolveCallTimeout()).toBe(2500);
    expect(resolveCallTimeout(500)).toBe(500);
    expect(resolveCallTimeout(-1)).toBe(2500);

    const args = ['--timeout', '7500', 'server'];
    expect(consumeTimeoutFlag(args, 0)).toBe(7_500);
    expect(args).toEqual(['server']);
  });

  it('falls back for non-positive and partially numeric environment values', () => {
    for (const value of ['0', '-1', '1s', '10abc', '100.5']) {
      vi.stubEnv('MCPORTER_CALL_TIMEOUT', value);
      vi.stubEnv('MCPORTER_LIST_TIMEOUT', value);
      expect(resolveCallTimeout()).toBe(60_000);
      expect(resolveListTimeout()).toBe(30_000);
    }
  });

  it('rejects non-positive and partially numeric CLI flag values', () => {
    for (const value of ['0', '-1', '1s', '10abc', '100.5']) {
      expect(() => consumeTimeoutFlag([`--timeout=${value}`], 0)).toThrow(
        new CliUsageError('--timeout must be a positive integer (milliseconds).')
      );
      expect(() => consumeTimeoutFlag([`--timeout=${value}`], 0)).toThrow(CliUsageError);
    }
  });

  it('reports a missing value as a usage error', () => {
    expect(() => consumeTimeoutFlag(['--timeout'], 0)).toThrow(CliUsageError);
    expect(() => consumeTimeoutFlag(['--timeout'], 0)).toThrow("Flag '--timeout' requires a value.");
  });
});
