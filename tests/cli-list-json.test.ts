import { describe, expect, it, vi } from 'vitest';
import { handleList as runHandleList } from '../src/cli/list-command.js';
import type { ServerDefinition } from '../src/config.js';
import type { Runtime } from '../src/runtime.js';

const healthyDefinition: ServerDefinition = {
  name: 'healthy',
  command: { kind: 'http', url: new URL('https://healthy.example.com/mcp') },
};

const authDefinition: ServerDefinition = {
  name: 'auth-server',
  command: { kind: 'http', url: new URL('https://auth.example.com/mcp') },
};

function createRuntime(): Runtime {
  const definitions = [healthyDefinition, authDefinition];
  return {
    getDefinitions: () => definitions,
    getDefinition: (name: string) => {
      const definition = definitions.find((entry) => entry.name === name);
      if (!definition) {
        throw new Error(`Unknown server '${name}'`);
      }
      return definition;
    },
    registerDefinition: vi.fn(),
    listTools: vi.fn((name: string) => {
      if (name === 'healthy') {
        return Promise.resolve([{ name: 'list_documents' }]);
      }
      return Promise.reject(new Error('HTTP error 401: auth required'));
    }),
  } as unknown as Runtime;
}

describe('handleList JSON output', () => {
  it.each(['text', 'json'])('preserves %s ordering when servers finish out of order', async (format) => {
    const runtime = createRuntime();
    const firstServer = Promise.withResolvers<Array<{ name: string }>>();
    runtime.listTools = vi.fn((name) =>
      name === 'healthy' ? firstServer.promise : Promise.resolve([{ name: 'fast_tool' }])
    );
    const getConnectionInfo = vi.fn().mockResolvedValue(undefined);
    runtime.getConnectionInfo = getConnectionInfo;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const listing = runHandleList(runtime, format === 'json' ? ['--json'] : []);

    try {
      await vi.waitFor(() => expect(getConnectionInfo).toHaveBeenCalledWith('auth-server'));
      if (format === 'text') {
        expect(logSpy.mock.calls.some(([line]) => String(line).startsWith('- auth-server'))).toBe(true);
        expect(logSpy.mock.calls.some(([line]) => String(line).startsWith('- healthy'))).toBe(false);
      } else {
        expect(logSpy).not.toHaveBeenCalled();
      }
      firstServer.resolve([{ name: 'slow_tool' }]);
      await listing;

      if (format === 'json') {
        const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
        expect(payload.servers.map((entry: { name: string }) => entry.name)).toEqual(['healthy', 'auth-server']);
        expect(payload.servers.map((entry: { tools: Array<{ name: string }> }) => entry.tools[0]?.name)).toEqual([
          'slow_tool',
          'fast_tool',
        ]);
      } else {
        const rows = logSpy.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('- '));
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatch(/^- auth-server/);
        expect(rows[1]).toMatch(/^- healthy/);
      }
    } finally {
      firstServer.resolve([]);
      await listing;
      logSpy.mockRestore();
    }
  });

  it('emits aggregated status counts', async () => {
    const runtime = createRuntime();
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await runHandleList(runtime, ['--json']);

      const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
      expect(payload.mode).toBe('list');
      expect(payload.counts.auth).toBe(1);
      const healthyEntry = payload.servers.find((entry: { name: string }) => entry.name === 'healthy');
      expect(healthyEntry.status).toBe('ok');
      const authEntry = payload.servers.find((entry: { name: string }) => entry.name === 'auth-server');
      expect(authEntry.status).toBe('auth');
      expect(authEntry.issue.kind).toBe('auth');
      expect(process.exitCode).toBeUndefined();
    } finally {
      logSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it.each([false, true])(
    'includes exact schemas only when requested in aggregate JSON (schema: %s)',
    async (schema) => {
      const runtime = createRuntime();
      const inputSchema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
      const outputSchema = { type: 'object', properties: { ok: { const: true } } };
      runtime.listTools = vi.fn<Runtime['listTools']>(async (_name, options) => [
        options?.includeSchema ? { name: 'read', inputSchema, outputSchema } : { name: 'read' },
      ]);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      try {
        await runHandleList(runtime, schema ? ['--json', '--schema'] : ['--json']);
        const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
        expect(payload.servers[0].tools).toEqual([
          schema ? { name: 'read', inputSchema, outputSchema } : { name: 'read' },
        ]);
      } finally {
        logSpy.mockRestore();
      }
    }
  );

  it('sets a non-zero exit code for unhealthy multi-server checks when requested', async () => {
    const runtime = createRuntime();
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await runHandleList(runtime, ['--json', '--exit-code']);

      const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
      expect(payload.counts.auth).toBe(1);
      expect(process.exitCode).toBe(1);
    } finally {
      logSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it('suppresses output and sets the exit code for quiet checks', async () => {
    const runtime = createRuntime();
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await runHandleList(runtime, ['--quiet']);

      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it('emits a concise single-server status payload', async () => {
    const runtime = createRuntime();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runHandleList(runtime, ['healthy', '--status', '--json']);

    const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
    expect(payload.mode).toBe('list');
    expect(payload.counts.ok).toBe(1);
    expect(payload.servers).toHaveLength(1);
    expect(payload.servers[0].name).toBe('healthy');
    expect(payload.servers[0].status).toBe('ok');

    logSpy.mockRestore();
  });

  it('rejects status checks for configured tool selectors', async () => {
    const runtime = createRuntime();

    await expect(runHandleList(runtime, ['healthy.list_documents', '--status'])).rejects.toThrow(
      '--status cannot be used with a tool selector.'
    );
  });
});
