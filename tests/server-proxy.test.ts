import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ServerDefinition } from '../src/config';
import type { CallResult } from '../src/index.js';
import type { Runtime, ServerToolInfo } from '../src/runtime';
import { readSchemaCache, writeSchemaCache } from '../src/schema-cache';
import { createServerProxy, type ServerProxy } from '../src/server-proxy';

function createMockRuntime(
  toolSchemas: Record<string, unknown> = {},
  listToolsImpl?: Runtime['listTools'],
  definitionOverrides: Partial<ServerDefinition> = {}
) {
  const listTools = listToolsImpl
    ? vi.fn(listToolsImpl)
    : vi.fn(async () =>
        Object.entries(toolSchemas).map(([name, schema]) => ({
          name,
          description: '',
          inputSchema: schema,
        }))
      );
  const definition: ServerDefinition = {
    name: 'mock',
    command: { kind: 'stdio', command: 'mock', args: [], cwd: process.cwd() },
    ...definitionOverrides,
  };
  return {
    callTool: vi.fn<Runtime['callTool']>(async (_, __, options) => options),
    listTools,
    getDefinition: vi.fn(() => definition),
    getDefinitions: () => [definition],
    listServers: () => [definition.name],
    registerDefinition: vi.fn(),
    listResources: vi.fn(),
    readResource: vi.fn(),
    connect: vi.fn(),
    close: vi.fn(),
  } satisfies Runtime;
}

function tool(proxy: ServerProxy, property: string): (...args: unknown[]) => Promise<CallResult> {
  const method = Reflect.get(proxy, property);
  if (typeof method !== 'function') throw new Error(`Missing proxy method ${property}`);
  return method;
}

async function cacheDirectory() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-schema-'));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('createServerProxy', () => {
  it.each(['__proto__', 'constructor', 'toString'])('requires an own %s argument', async (key) => {
    const schema = {
      type: 'object',
      properties: { [key]: { type: 'string' }, other: { type: 'string' } },
      required: [key],
    };
    const runtime = createMockRuntime({ echo: schema });
    const proxy = createServerProxy(runtime, 'mock', {
      cacheSchemas: false,
    });
    await expect(tool(proxy, 'echo')({ other: 'value' })).rejects.toThrow('Missing required arguments');
    expect(runtime.callTool).not.toHaveBeenCalled();
  });

  it.each(['__proto__', 'constructor', 'toString', ''])(
    'preserves %s in defaults and positional arguments',
    async (key) => {
      const schema = {
        type: 'object',
        properties: { [key]: { type: 'string', default: 'default-value' } },
        required: [key],
      };
      const runtime = createMockRuntime({ echo: schema });
      const proxy = createServerProxy(runtime, 'mock', {
        cacheSchemas: false,
      });
      await tool(proxy, 'echo')();
      expect(runtime.callTool.mock.calls.at(-1)?.[2]?.args).toStrictEqual({ [key]: 'default-value' });
      await tool(proxy, 'echo')('positional-value');
      expect(runtime.callTool.mock.calls.at(-1)?.[2]?.args).toStrictEqual({ [key]: 'positional-value' });
      await tool(proxy, 'echo')({ [key]: 'named-value' });
      expect(runtime.callTool.mock.calls.at(-1)?.[2]?.args).toStrictEqual({ [key]: 'named-value' });
    }
  );

  it('persists distinct exact tool names instead of overwriting mapped aliases', async () => {
    const tokenCacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcporter-exact-cache-'));
    const schemas = Object.fromEntries(
      ['foo-bar', 'fooBar'].map((name) => [name, { type: 'object', properties: { marker: { default: name } } }])
    );
    const runtime = createMockRuntime(schemas, undefined, { tokenCacheDir });
    const proxy = createServerProxy(runtime, 'mock', {
      initialSchemas: schemas,
    });
    try {
      await tool(proxy, 'fooBar')();
      const snapshot = JSON.parse(await fs.readFile(path.join(tokenCacheDir, 'schema.json'), 'utf8'));
      expect(snapshot.tools).toEqual(schemas);
    } finally {
      await fs.rm(tokenCacheDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('prefers exact names over loose aliases with initial schemas: %s', async (preload) => {
    const names = [
      '1password_get_item',
      '__1password_get_item',
      'tools.search',
      '__proto__',
      '__defineGetter__',
      'foo-bar',
      'fooBar',
    ];
    const schemas = Object.fromEntries(
      names.map((name) => [name, { type: 'object', properties: { marker: { default: name } } }])
    );
    const runtime = createMockRuntime(schemas);
    const proxy = createServerProxy(runtime, 'digits', {
      cacheSchemas: false,
      ...(preload ? { initialSchemas: schemas } : {}),
    });

    // Start with the later alias so a cold metadata fetch must re-resolve the exact name.
    for (const name of names.toReversed()) {
      await tool(proxy, name)();
      expect(runtime.callTool).toHaveBeenLastCalledWith('digits', name, { args: { marker: name } });
    }
    await tool(proxy, '1passwordGetItem')();
    expect(runtime.callTool).toHaveBeenLastCalledWith('digits', '1password_get_item', {
      args: { marker: '1password_get_item' },
    });
  });

  it('exposes direct call and listTools methods without proxy name mapping', async () => {
    const runtime = createMockRuntime();
    const proxy = createServerProxy(runtime, 'direct', { cacheSchemas: false });

    await proxy.call('literal.tool', { args: { value: 1 } });
    await proxy.listTools({ includeSchema: true });

    expect(runtime.callTool).toHaveBeenCalledWith('direct', 'literal.tool', { args: { value: 1 } });
    expect(runtime.listTools).toHaveBeenCalledWith('direct', { includeSchema: true });
  });

  it('stays non-thenable so async code can await or return the proxy', async () => {
    const runtime = createMockRuntime();
    const proxy = createServerProxy(runtime, 'mock', { cacheSchemas: false });
    const makeProxy = async () => proxy;

    expect(Reflect.get(proxy, 'then')).toBeUndefined();
    await expect(makeProxy()).resolves.toBe(proxy);
    expect(runtime.callTool).not.toHaveBeenCalled();

    // A server tool named `then` stays reachable through proxy.call().
    await proxy.call('then', { args: {} });
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'then', { args: {} });
  });

  it('supports both custom mapper signatures and rejects symbol tool names', async () => {
    const runtime = createMockRuntime();
    const legacy = createServerProxy(runtime, 'mapped', (property) => `legacy-${String(property)}`, {
      cacheSchemas: false,
    });
    await tool(legacy, 'action')();

    const configured = createServerProxy(runtime, 'mapped', {
      cacheSchemas: false,
      mapPropertyToTool: (property) => `configured-${String(property)}`,
    });
    await tool(configured, 'action')();

    expect(runtime.callTool).toHaveBeenCalledWith('mapped', 'legacy-action', {});
    expect(runtime.callTool).toHaveBeenCalledWith('mapped', 'configured-action', {});
    const defaultProxy = createServerProxy(runtime, 'mapped', { cacheSchemas: false });
    expect(() => Reflect.get(defaultProxy, Symbol('tool'))).toThrow('Tool name must be a string');
  });

  it('applies defaults without arguments and rejects missing or excessive positional values', async () => {
    const runtime = createMockRuntime({
      defaults: {
        type: 'object',
        properties: { mode: { type: 'string', default: 'safe' } },
      },
      required: {
        type: 'object',
        properties: { first: { type: 'string' }, second: { type: 'string' } },
        required: ['first', 'second'],
      },
    });
    const proxy = createServerProxy(runtime, 'mock', {
      cacheSchemas: false,
      initialSchemas: { invalid: null, defaults: { type: 'object', properties: { mode: { default: 'safe' } } } },
    });

    await tool(proxy, 'defaults')();
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'defaults', { args: { mode: 'safe' } });

    const discovered = createServerProxy(runtime, 'mock', {
      cacheSchemas: false,
    });
    await expect(tool(discovered, 'required')('one')).rejects.toThrow('Missing required arguments: second');
    await expect(tool(discovered, 'required')('one', 'two', 'three')).rejects.toThrow(
      'Too many positional arguments for tool "required"'
    );
  });

  it('passes positional arguments through as an array when metadata is unavailable', async () => {
    const runtime = createMockRuntime({}, async () => Promise.reject(new Error('offline')));
    const proxy = createServerProxy(runtime, 'mock', {
      cacheSchemas: false,
    });

    await tool(proxy, 'unknown')('one', 2);

    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'unknown', { args: ['one', 2] });
  });

  it('maps camelCase property names to kebab-case tool names', async () => {
    const runtime = createMockRuntime({
      'resolve-library-id': {
        type: 'object',
        properties: {
          libraryName: { type: 'string' },
        },
        required: ['libraryName'],
      },
    });
    const context7 = createServerProxy(runtime, 'context7');

    const resolver = tool(context7, 'resolveLibraryId');
    const result = await resolver({ libraryName: 'react' });

    expect(runtime.callTool).toHaveBeenCalledWith('context7', 'resolve-library-id', { args: { libraryName: 'react' } });
    expect(result.raw).toEqual({ args: { libraryName: 'react' } });
  });

  it('merges args and options when both are provided', async () => {
    const runtime = createMockRuntime({
      'some-tool': {
        type: 'object',
        properties: {
          foo: { type: 'string' },
        },
        required: ['foo'],
      },
    });
    const proxy = createServerProxy(runtime, 'foo');

    const fn = tool(proxy, 'someTool');
    const result = await fn({ foo: 'bar' }, { tailLog: true });

    expect(runtime.callTool).toHaveBeenCalledWith('foo', 'some-tool', {
      args: { foo: 'bar' },
      tailLog: true,
    });
    expect(result.raw).toEqual({ args: { foo: 'bar' }, tailLog: true });
  });

  it('supports passing full call options as the first argument', async () => {
    const runtime = createMockRuntime();
    const proxy = createServerProxy(runtime, 'bar');

    const fn = tool(proxy, 'otherTool');
    const result = await fn({ args: { value: 1 }, tailLog: true });

    expect(runtime.callTool).toHaveBeenCalledWith('bar', 'other-tool', {
      args: { value: 1 },
      tailLog: true,
    });
    expect(result.raw).toEqual({ args: { value: 1 }, tailLog: true });
  });

  describe('schema cache', () => {
    const schemas = { 'some-tool': { type: 'object', properties: { foo: { type: 'string' } }, required: ['foo'] } };
    it('keeps the cached schema when the server refresh returns no tools', async () => {
      const runtime = createMockRuntime({}, undefined, { tokenCacheDir: await cacheDirectory() });
      await writeSchemaCache(runtime.getDefinition(), { updatedAt: new Date().toISOString(), tools: schemas });
      const proxy = createServerProxy(runtime, 'mock');
      const result = await tool(proxy, 'someTool')('bar');
      expect(result.raw).toEqual({ args: { foo: 'bar' } });
      expect(runtime.listTools).toHaveBeenCalledOnce();
    });

    it.each(['initial', 'discovered'])('persists %s schemas and only fetches missing metadata', async (source) => {
      const initial = source === 'initial';
      const runtime = createMockRuntime(initial ? {} : schemas, undefined, { tokenCacheDir: await cacheDirectory() });
      const proxy = createServerProxy(runtime, 'mock', { initialSchemas: initial ? schemas : undefined });
      await tool(proxy, 'someTool')({ foo: 'bar' });
      expect((await readSchemaCache(runtime.getDefinition()))?.tools).toEqual(schemas);
      expect(runtime.listTools).toHaveBeenCalledTimes(initial ? 0 : 1);
    });
  });

  it('applies named overrides after positional and explicit arguments and before defaults', async () => {
    const runtime = createMockRuntime({
      echo: {
        properties: { one: {}, two: {}, three: { default: 'fallback' }, four: { default: 4 } },
        required: ['two', 'one'],
      },
    });
    const proxy = createServerProxy(runtime, 'mock', { cacheSchemas: false });
    await tool(proxy, 'echo')(
      { args: { one: 'original', two: 'old', extra: true }, timeoutMs: 100 },
      'first',
      'second',
      { one: 'override', three: undefined }
    );
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'echo', {
      timeoutMs: 100,
      args: { two: 'first', one: 'override', three: 'fallback', four: 4, extra: true },
    });
  });

  it('applies schema defaults and validates required arguments', async () => {
    const runtime = createMockRuntime({
      'some-tool': {
        type: 'object',
        properties: {
          foo: { type: 'number', default: 42 },
          bar: { type: 'string' },
        },
        required: ['foo'],
      },
      'other-tool': {
        type: 'object',
        required: ['value'],
      },
    });

    const proxy = createServerProxy(runtime, 'test', { cacheSchemas: false });

    const someTool = tool(proxy, 'someTool');
    const result = await someTool({ bar: 'baz' });

    expect(runtime.callTool).toHaveBeenCalledWith('test', 'some-tool', {
      args: { foo: 42, bar: 'baz' },
    });
    expect(result.raw).toEqual({ args: { foo: 42, bar: 'baz' } });

    const otherTool = tool(proxy, 'otherTool');
    await expect(otherTool()).rejects.toThrow('Missing required arguments');
    expect(runtime.callTool).toHaveBeenCalledTimes(1);
  });

  it('continues when metadata fetch fails', async () => {
    const runtime = createMockRuntime({}, () => Promise.reject(new Error('metadata failure')));

    const proxy = createServerProxy(runtime, 'foo');

    const fn = tool(proxy, 'someTool');
    const result = await fn({ foo: 'bar' });

    expect(runtime.callTool).toHaveBeenCalledWith('foo', 'some-tool', {
      args: { foo: 'bar' },
    });
    expect(result.raw).toEqual({ args: { foo: 'bar' } });
  });

  it('maps primitive positional arguments onto required schema fields', async () => {
    const runtime = createMockRuntime({
      'get-library-docs': {
        type: 'object',
        properties: {
          context7CompatibleLibraryID: { type: 'string' },
          format: { type: 'string', default: 'markdown' },
        },
        required: ['context7CompatibleLibraryID'],
      },
    });

    const context7 = createServerProxy(runtime, 'context7');

    const fn = tool(context7, 'getLibraryDocs');
    const result = await fn('/ids/react');

    expect(runtime.callTool).toHaveBeenCalledWith('context7', 'get-library-docs', {
      args: {
        context7CompatibleLibraryID: '/ids/react',
        format: 'markdown',
      },
    });
    expect(result.raw).toEqual({
      args: {
        context7CompatibleLibraryID: '/ids/react',
        format: 'markdown',
      },
    });
  });

  it('supports multi-field positional arguments with additional arg bags', async () => {
    const runtime = createMockRuntime({
      firecrawl_scrape: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          formats: { type: ['string', 'array'], default: 'markdown' },
          waitFor: { type: 'number' },
          mobile: { type: 'boolean', default: false },
        },
        required: ['url'],
      },
    });

    const firecrawl = createServerProxy(runtime, 'firecrawl');

    const fn = tool(firecrawl, 'firecrawlScrape');
    const result = await fn('https://example.com/docs', ['markdown', 'html'], { waitFor: 5000 }, { tailLog: true });

    expect(runtime.callTool).toHaveBeenCalledWith('firecrawl', 'firecrawl_scrape', {
      args: {
        url: 'https://example.com/docs',
        formats: ['markdown', 'html'],
        waitFor: 5000,
        mobile: false,
      },
      tailLog: true,
    });
    expect(result.raw).toEqual({
      args: {
        url: 'https://example.com/docs',
        formats: ['markdown', 'html'],
        waitFor: 5000,
        mobile: false,
      },
      tailLog: true,
    });
  });

  it('suppresses OAuth for both schema discovery and the tool call', async () => {
    const runtime = createMockRuntime({
      'some-tool': {
        type: 'object',
        properties: {
          foo: { type: 'string' },
          disableOAuth: { type: 'boolean' },
        },
        required: ['foo'],
      },
    });
    const proxy = createServerProxy(runtime, 'mock');
    const fn = tool(proxy, 'someTool');

    await fn({ foo: 'bar' }, { disableOAuth: true });

    expect(runtime.listTools).toHaveBeenCalledWith('mock', {
      includeSchema: true,
      disableOAuth: true,
    });
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'some-tool', {
      args: { foo: 'bar' },
      disableOAuth: true,
    });
  });

  it('detects disableOAuth metadata options before later argument objects', async () => {
    const runtime = createMockRuntime({
      'some-tool': {
        type: 'object',
        properties: {
          foo: { type: 'string' },
        },
        required: ['foo'],
      },
    });
    const proxy = createServerProxy(runtime, 'mock');
    const fn = tool(proxy, 'someTool');

    await fn({ disableOAuth: true }, { foo: 'bar' });

    expect(runtime.listTools).toHaveBeenCalledWith('mock', {
      includeSchema: true,
      disableOAuth: true,
    });
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'some-tool', {
      args: { foo: 'bar' },
      disableOAuth: true,
    });
  });

  it('preserves schema-owned disableOAuth fields after metadata discovery', async () => {
    const runtime = createMockRuntime({
      'some-tool': {
        type: 'object',
        properties: {
          disableOAuth: { type: 'boolean' },
        },
        required: ['disableOAuth'],
      },
    });
    const proxy = createServerProxy(runtime, 'mock');
    const fn = tool(proxy, 'someTool');

    await fn({ disableOAuth: true });

    expect(runtime.listTools).toHaveBeenCalledWith('mock', {
      includeSchema: true,
    });
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'some-tool', {
      args: { disableOAuth: true },
    });
  });

  it('preserves schema-owned disableOAuth fields beside proxy options', async () => {
    const runtime = createMockRuntime({
      'some-tool': {
        type: 'object',
        properties: {
          disableOAuth: { type: 'boolean' },
        },
        required: ['disableOAuth'],
      },
    });
    const proxy = createServerProxy(runtime, 'mock');
    const fn = tool(proxy, 'someTool');

    await fn({ disableOAuth: true }, { tailLog: true });

    expect(runtime.listTools).toHaveBeenCalledWith('mock', {
      includeSchema: true,
      autoAuthorize: false,
    });
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'some-tool', {
      args: { disableOAuth: true },
      tailLog: true,
    });
  });

  it('preserves schema-owned disableOAuth fields beside positional arguments', async () => {
    const runtime = createMockRuntime({
      'some-tool': {
        type: 'object',
        properties: {
          value: { type: 'string' },
          disableOAuth: { type: 'boolean' },
        },
        required: ['value', 'disableOAuth'],
      },
    });
    const proxy = createServerProxy(runtime, 'mock');
    const fn = tool(proxy, 'someTool');

    await fn('x', { disableOAuth: true });

    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'some-tool', {
      args: {
        value: 'x',
        disableOAuth: true,
      },
    });
  });

  it('does not override active OAuth posture when schema discovery is cached', async () => {
    const schema = {
      type: 'object',
      properties: {
        value: { type: 'string' },
        disableOAuth: { type: 'boolean' },
      },
      required: ['value', 'disableOAuth'],
    };
    const runtime = createMockRuntime({ 'some-tool': schema });
    const proxy = createServerProxy(runtime, 'mock', {
      initialSchemas: { 'some-tool': schema },
    });
    const fn = tool(proxy, 'someTool');

    await fn('x', { disableOAuth: true });

    expect(runtime.listTools).not.toHaveBeenCalled();
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'some-tool', {
      args: {
        value: 'x',
        disableOAuth: true,
      },
    });
  });

  it('suppresses schema discovery for split proxy option bags', async () => {
    const runtime = createMockRuntime({
      ping: {
        type: 'object',
        properties: {},
      },
    });
    const proxy = createServerProxy(runtime, 'mock');
    const fn = tool(proxy, 'ping');

    await fn({ disableOAuth: true }, { tailLog: true });

    expect(runtime.listTools).toHaveBeenCalledWith('mock', {
      includeSchema: true,
      autoAuthorize: false,
    });
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'ping', {
      disableOAuth: true,
      tailLog: true,
    });
  });

  it('supports explicit args envelopes for option-only disableOAuth metadata discovery', async () => {
    const runtime = createMockRuntime({
      ping: {
        type: 'object',
        properties: {},
      },
    });
    const proxy = createServerProxy(runtime, 'mock');
    const fn = tool(proxy, 'ping');

    await fn({ args: {}, disableOAuth: true });

    expect(runtime.listTools).toHaveBeenCalledWith('mock', {
      includeSchema: true,
      disableOAuth: true,
    });
    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'ping', {
      args: {},
      disableOAuth: true,
    });
  });

  it('does not join an unsuppressed in-flight schema fetch for a disabled-OAuth call', async () => {
    const tools: ServerToolInfo[] = [
      {
        name: 'ping',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
    ];
    const pending = Promise.withResolvers<ServerToolInfo[]>();
    const runtime = createMockRuntime({}, (_, options) =>
      options?.disableOAuth === true ? Promise.resolve(tools) : pending.promise
    );
    const { listTools } = runtime;
    const proxy = createServerProxy(runtime, 'mock', {
      cacheSchemas: false,
    });
    const fn = tool(proxy, 'ping');

    const ordinary = fn();
    await vi.waitFor(() => expect(listTools).toHaveBeenCalledTimes(1));
    const suppressed = fn({ args: {}, disableOAuth: true });

    await expect(suppressed).resolves.toBeDefined();
    expect(listTools).toHaveBeenNthCalledWith(2, 'mock', {
      includeSchema: true,
      disableOAuth: true,
    });
    pending.resolve(tools);
    await ordinary;
  });

  it('preserves schema-owned fields that share proxy option names', async () => {
    const runtime = createMockRuntime({
      wait: {
        type: 'object',
        properties: {
          timeout: { type: 'number' },
        },
        required: ['timeout'],
      },
    });
    const proxy = createServerProxy(runtime, 'mock');
    const fn = tool(proxy, 'wait');

    await fn({ timeout: 1000 });

    expect(runtime.callTool).toHaveBeenCalledWith('mock', 'wait', {
      args: { timeout: 1000 },
    });
  });
});
