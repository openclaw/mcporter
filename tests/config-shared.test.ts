import { describe, expect, it, vi } from 'vitest';
import { findServerNameWithFuzzyMatch, resolveServerDefinition } from '../src/cli/config/shared.js';
import { CliUsageError } from '../src/cli/errors.js';
import type { ServerDefinition } from '../src/config-schema.js';

function buildServers(): ServerDefinition[] {
  return [
    {
      name: 'linear',
      command: { kind: 'http', url: new URL('https://linear.app/mcp'), headers: {} },
    },
    {
      name: 'slack',
      command: { kind: 'stdio', command: 'slack-mcp', args: [], cwd: '/tmp' },
    },
  ];
}

describe('config shared helpers', () => {
  it('auto-corrects close names when resolving server definitions', () => {
    const logSpy = vi.fn();
    const server = resolveServerDefinition('linea', buildServers(), logSpy);
    expect(server.name).toBe('linear');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Auto-corrected server name to linear'));
  });

  it('logs a distant suggestion once without selecting it', () => {
    const log = vi.fn();
    expect(() => resolveServerDefinition('unknown', buildServers(), log)).toThrow(CliUsageError);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Did you mean'));
  });

  it('throws when no close match exists', () => {
    expect(() => resolveServerDefinition('unknown', buildServers(), null)).toThrow(
      new CliUsageError("Unknown server 'unknown'.")
    );
  });

  it('returns matched name when helper finds direct match', () => {
    const logSpy = vi.fn();
    const match = findServerNameWithFuzzyMatch('linear', ['linear', 'other'], logSpy);
    expect(match).toBe('linear');
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('returns null when fuzzy helper has no candidate', () => {
    const match = findServerNameWithFuzzyMatch('nothing', ['alpha', 'beta'], null);
    expect(match).toBeNull();
  });
});
