import { afterEach, describe, expect, it, vi } from 'vitest';

const command = { kind: 'stdio' as const, command: 'custom-mcp', args: [], cwd: process.cwd() };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('keep-alive environment overrides', () => {
  it('forces named servers into keep-alive mode', async () => {
    vi.stubEnv('MCPORTER_KEEPALIVE', ' custom , unused ');
    const { resolveLifecycle } = await import('../src/lifecycle.js');
    expect(resolveLifecycle('custom', undefined, command)).toEqual({ mode: 'keep-alive' });
  });

  it('forces default keep-alive servers off by canonical command name', async () => {
    vi.stubEnv('MCPORTER_DISABLE_KEEPALIVE', 'chrome-devtools');
    const { resolveLifecycle } = await import('../src/lifecycle.js');
    const chrome = { ...command, args: ['chrome-devtools-mcp@latest'] };
    expect(resolveLifecycle('browser', undefined, chrome)).toBeUndefined();
  });

  it('gives explicit inclusions precedence over wildcard exclusions', async () => {
    vi.stubEnv('MCPORTER_KEEPALIVE', 'CUSTOM');
    vi.stubEnv('MCPORTER_DISABLE_KEEPALIVE', '*');
    const { resolveLifecycle } = await import('../src/lifecycle.js');
    expect(resolveLifecycle('custom', 'ephemeral', command)).toEqual({ mode: 'keep-alive' });
    expect(resolveLifecycle('other', 'keep-alive', command)).toBeUndefined();
  });

  it('supports wildcard opt-in', async () => {
    vi.stubEnv('MCPORTER_KEEPALIVE', '*');
    const { resolveLifecycle } = await import('../src/lifecycle.js');
    expect(resolveLifecycle('anything', undefined, command)).toEqual({ mode: 'keep-alive' });
  });
});
