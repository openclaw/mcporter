import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, expect, it, vi } from 'vitest';
import { McporterStdioTransport } from '../src/runtime/stdio-transport.js';
import { evaluateStdioLogPolicy, flushStdioLogs, type StdioLogMode } from '../src/sdk-stdio-logging.js';

function evaluate(mode: StdioLogMode, hasStderr: boolean, exitCode: number | null) {
  return evaluateStdioLogPolicy(mode, hasStderr, exitCode);
}

describe('McporterStdioTransport', () => {
  it('is an SDK stdio subclass with stderr available before start', () => {
    const transport = new McporterStdioTransport({ command: 'unused' });
    expect(transport).toBeInstanceOf(StdioClientTransport);
    expect(transport.stderr).not.toBeNull();
  });

  it('prints logs in auto mode only for a non-zero exit with stderr', () => {
    expect(evaluate('auto', true, 1)).toBe(true);
    expect(evaluate('auto', true, 0)).toBe(false);
    expect(evaluate('auto', false, 1)).toBe(false);
  });

  it('keeps server diagnostics off stdout when a child exits with an error', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      flushStdioLogs({ command: 'fixture', code: 1, stderrChunks: ['shutting ', 'down'], listeners: [] });
      expect(log).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith('[mcporter] stderr from fixture');
      expect(stderr).toHaveBeenCalledWith('shutting down');
      expect(error).toHaveBeenLastCalledWith('');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('supports always and silent policy overrides', () => {
    expect(evaluate('always', true, 0)).toBe(true);
    expect(evaluate('always', true, null)).toBe(true);
    expect(evaluate('silent', true, 2)).toBe(false);
    expect(evaluate('silent', true, null)).toBe(false);
  });
});
