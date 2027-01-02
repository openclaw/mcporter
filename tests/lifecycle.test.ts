import { describe, expect, it } from 'vitest';
import { RawEntrySchema, type CommandSpec } from '../src/config-schema.js';
import { canonicalKeepAliveName, isKeepAliveServer, resolveLifecycle } from '../src/lifecycle.js';

const CHROME_COMMAND: CommandSpec = {
  kind: 'stdio',
  command: 'npx',
  args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl', '${CHROME_DEVTOOLS_URL}'],
  cwd: process.cwd(),
};

const CHROME_COMMAND_ESCAPED: CommandSpec = {
  kind: 'stdio',
  command: 'npx',
  args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl', String.raw`\${CHROME_DEVTOOLS_URL}`],
  cwd: process.cwd(),
};

const CHROME_COMMAND_FALLBACK: CommandSpec = {
  kind: 'stdio',
  command: 'npx',
  args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl=${CHROME_DEVTOOLS_URL:-http://127.0.0.1:9222}'],
  cwd: process.cwd(),
};

const CHROME_COMMAND_ENV: CommandSpec = {
  kind: 'stdio',
  command: 'npx',
  args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl', '$env:CHROME_DEVTOOLS_URL'],
  cwd: process.cwd(),
};

const CHROME_COMMAND_OTHER_VAR: CommandSpec = {
  kind: 'stdio',
  command: 'npx',
  args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl', '$env:CHROME_DEVTOOLS_URL_OVERRIDE'],
  cwd: process.cwd(),
};

const CLOUDBASE_NPX_COMMAND: CommandSpec = {
  kind: 'stdio',
  command: 'npx',
  args: ['-y', '@cloudbase/cloudbase-mcp@latest'],
  cwd: process.cwd(),
};

const CLOUDBASE_BIN_COMMAND: CommandSpec = {
  kind: 'stdio',
  command: 'cloudbase-mcp',
  args: [],
  cwd: process.cwd(),
};

const acceptsTimeout = (idleTimeoutMs: unknown) =>
  RawEntrySchema.safeParse({
    command: 'tool',
    lifecycle: { mode: 'keep-alive', idleTimeoutMs },
  }).success;

describe('resolveLifecycle', () => {
  it('forces chrome-devtools placeholder runs to be ephemeral', () => {
    expect(resolveLifecycle('chrome-devtools', undefined, CHROME_COMMAND)?.mode).toBe('ephemeral');
    expect(resolveLifecycle('chrome-devtools', undefined, CHROME_COMMAND_ESCAPED)?.mode).toBe('ephemeral');
    expect(resolveLifecycle('chrome-devtools', undefined, CHROME_COMMAND_FALLBACK)?.mode).toBe('ephemeral');
  });

  it('forces chrome-devtools $env placeholder runs to be ephemeral', () => {
    const lifecycle = resolveLifecycle('chrome-devtools', undefined, CHROME_COMMAND_ENV);
    expect(lifecycle?.mode).toBe('ephemeral');
  });

  it('keeps chrome-devtools keep-alive when a different env var prefix is used', () => {
    expect(resolveLifecycle('chrome-devtools', undefined, CHROME_COMMAND_OTHER_VAR)?.mode).toBe('keep-alive');
  });

  it('auto-enables keep-alive for CloudBase MCP package commands', () => {
    const lifecycle = resolveLifecycle('cloudbase', undefined, CLOUDBASE_NPX_COMMAND);
    expect(lifecycle?.mode).toBe('keep-alive');
  });

  it('auto-enables keep-alive for CloudBase MCP binary commands', () => {
    const lifecycle = resolveLifecycle('tcb', undefined, CLOUDBASE_BIN_COMMAND);
    expect(lifecycle?.mode).toBe('keep-alive');
  });

  it('honors explicit ephemeral lifecycle for CloudBase MCP commands', () => {
    const lifecycle = resolveLifecycle('cloudbase', 'ephemeral', CLOUDBASE_NPX_COMMAND);
    expect(lifecycle?.mode).toBe('ephemeral');
  });

  it('defaults shorthand, object and built-in keep-alive servers to four hours', () => {
    for (const input of ['keep-alive', { mode: 'keep-alive' }, undefined] as const) {
      expect(resolveLifecycle('custom', input, CLOUDBASE_NPX_COMMAND)).toEqual({
        mode: 'keep-alive',
        idleTimeoutMs: 14_400_000,
      });
    }
  });

  it('accepts zero as the only numeric opt-out and validates integer milliseconds', () => {
    expect([0, 1, 14_400_000].every(acceptsTimeout)).toBe(true);
    expect([-1, 0.1, 1.5, null, false, '0', Infinity].some(acceptsTimeout)).toBe(false);
    const lifecycle = { mode: 'keep-alive' as const, idleTimeoutMs: 0 };
    expect(resolveLifecycle('custom', lifecycle, CLOUDBASE_NPX_COMMAND)).toEqual(lifecycle);
  });

  it('coerces explicit lifecycle objects and ignores invalid idle timeouts', () => {
    expect(resolveLifecycle('custom', { mode: 'keep-alive', idleTimeoutMs: 1250.9 }, CLOUDBASE_NPX_COMMAND)).toEqual({
      mode: 'keep-alive',
      idleTimeoutMs: 1250,
    });
    expect(resolveLifecycle('custom', { mode: 'keep-alive', idleTimeoutMs: -1 }, CLOUDBASE_NPX_COMMAND)).toEqual({
      mode: 'keep-alive',
      idleTimeoutMs: 14_400_000,
    });
    expect(resolveLifecycle('custom', { mode: 'ephemeral' }, CLOUDBASE_NPX_COMMAND)).toEqual({ mode: 'ephemeral' });
    expect(
      resolveLifecycle('custom', 'invalid' as never, { kind: 'http', url: new URL('https://example.com') })
    ).toBeUndefined();
  });

  it('identifies canonical commands and exposes keep-alive predicates', () => {
    expect(canonicalKeepAliveName({ kind: 'http', url: new URL('https://example.com') })).toBeUndefined();
    expect(canonicalKeepAliveName(CLOUDBASE_NPX_COMMAND)).toBe('cloudbase');
    expect(isKeepAliveServer(undefined)).toBe(false);
    expect(isKeepAliveServer({ name: 'x', command: CLOUDBASE_NPX_COMMAND, lifecycle: { mode: 'keep-alive' } })).toBe(
      true
    );
    expect(isKeepAliveServer({ name: 'x', command: CLOUDBASE_NPX_COMMAND, lifecycle: { mode: 'ephemeral' } })).toBe(
      false
    );
  });
});
