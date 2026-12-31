import { describe, expect, it, vi } from 'vitest';
import { resolveEphemeralServer } from '../src/cli/adhoc-server.js';
import type { ServerDefinition } from '../src/config.js';

process.env.MCPORTER_DISABLE_AUTORUN = '1';
const cliModulePromise = import('../src/cli.js');

describe('CLI call execution behavior', () => {
  it('defers unsafe numeric literals until their actual schema can distinguish strings from numeric/JSON inputs', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [
        {
          name: 'echo',
          inputSchema: {
            type: 'object',
            properties: {
              ids: { type: 'array', items: { type: 'string' } },
              text: { type: 'string' },
              limit: { type: 'number' },
            },
          },
        },
      ],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const args of [['--ids', '[9007199254740993]'], ['ids=[9007199254740993]'], ['limit=0.10000000000000001']])
        await expect(handleCall(runtime, ['demo.echo', ...args])).rejects.toThrow('Unsupported numeric precision');
      await expect(handleCall(runtime, ['demo', 'echo', '[9007199254740993]'])).rejects.toThrow(
        'Unsupported numeric precision'
      );
      expect(callTool).not.toHaveBeenCalled();
      await handleCall(runtime, ['demo.echo', 'text={"id":9007199254740993}']);
      expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ text: '{"id":9007199254740993}' });
      await handleCall(runtime, ['demo.echo', 'text=0.10000000000000001']);
      expect(callTool.mock.calls[1]?.[2]?.args).toEqual({ text: '0.10000000000000001' });
      await handleCall(runtime, ['demo.echo', '--ids', '730027840032501799']);
      expect(callTool.mock.calls[2]?.[2]?.args).toEqual({ ids: ['730027840032501799'] });
    } finally {
      log.mockRestore();
    }
  });
  it.each([undefined, { text: { type: 'string' } }])(
    'preserves exact numeric text in string dictionaries',
    async (properties) => {
      const { handleCall } = await cliModulePromise;
      const { runtime, callTool } = createRuntimeStub({
        demo: [{ name: 'echo', inputSchema: { type: 'object', properties, additionalProperties: { type: 'string' } } }],
      });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await handleCall(runtime, ['demo.echo', 'externalId=730027840032501799', 'infinity=Infinity']);
        expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ externalId: '730027840032501799', infinity: 'Infinity' });
      } finally {
        log.mockRestore();
      }
    }
  );
  it('preserves prior literal numeric strings with unconstrained schemas but rejects numeric coercion', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({ demo: [{ name: 'echo', inputSchema: { type: 'object' } }] });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleCall(runtime, ['demo.echo', 'id=730027840032501799']);
      expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ id: '730027840032501799' });
      await expect(handleCall(runtime, ['demo.echo', 'id=9007199254740992'])).rejects.toThrow(
        'Unsupported numeric precision'
      );
      await expect(handleCall(runtime, ['demo.echo', 'id=[9007199254740993]'])).rejects.toThrow(
        'Unsupported numeric precision'
      );
    } finally {
      log.mockRestore();
    }
  });
  it.each([
    { properties: {}, patternProperties: { '^id_': { type: 'string' } }, additionalProperties: false, allowed: true },
    {
      properties: {},
      patternProperties: { '^id_': { type: 'number' } },
      additionalProperties: { type: 'string' },
      allowed: false,
    },
    {
      properties: { id_external: { type: 'string' } },
      patternProperties: { '^id_': { type: 'number' } },
      additionalProperties: false,
      allowed: false,
    },
  ])('honors property and pattern constraints before dictionary fallbacks', async ({ allowed, ...schema }) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [{ name: 'echo', inputSchema: { type: 'object', ...schema } }],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const call = handleCall(runtime, ['demo.echo', 'id_external=730027840032501799']);
      if (allowed) {
        await call;
        expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ id_external: '730027840032501799' });
      } else {
        await expect(call).rejects.toThrow('Unsupported numeric precision');
        expect(callTool).not.toHaveBeenCalled();
      }
    } finally {
      log.mockRestore();
    }
  });
  it.each([
    { allOf: [{ properties: { id: { type: 'string' } } }], allowed: true },
    { properties: { id: { type: 'string' } }, allOf: [{ properties: { id: { type: 'number' } } }], allowed: false },
    { anyOf: [{ properties: { id: { type: 'number' } } }, { properties: { id: { type: 'string' } } }], allowed: true },
    {
      allOf: [{ anyOf: [{ properties: { id: { type: 'string' } } }] }, { properties: { id: { type: 'number' } } }],
      allowed: false,
    },
  ])('respects object-level composed schemas for exact strings', async ({ allowed, ...schema }) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [{ name: 'echo', inputSchema: { type: 'object', ...schema } }],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const call = handleCall(runtime, ['demo.echo', 'id=9007199254740992']);
      if (allowed) {
        await call;
        expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ id: '9007199254740992' });
      } else {
        await expect(call).rejects.toThrow('Unsupported numeric precision');
        expect(callTool).not.toHaveBeenCalled();
      }
    } finally {
      log.mockRestore();
    }
  });
  it('maps positional values to prototype-named schema fields', async () => {
    const { handleCall } = await cliModulePromise;
    const keys = ['__proto__', 'constructor', 'toString'];
    const { runtime, callTool } = createRuntimeStub({
      demo: [
        {
          name: 'echo',
          inputSchema: { type: 'object', properties: Object.fromEntries(keys.map((key) => [key, { type: 'string' }])) },
        },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleCall(runtime, ['demo.echo("proto", "ctor", "string")']);
      const args = callTool.mock.calls[0]?.[2]?.args;
      expect(JSON.parse(JSON.stringify(args))).toEqual({
        ['__proto__']: 'proto',
        constructor: 'ctor',
        toString: 'string',
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it('coerces prototype-named numeric flags using the declared string schema', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [{ name: 'echo', inputSchema: { type: 'object', properties: { ['__proto__']: { type: 'string' } } } }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleCall(runtime, ['demo.echo', '--__proto__', '123']);
      const args = callTool.mock.calls[0]?.[2]?.args;
      expect(JSON.parse(JSON.stringify(args))).toEqual({ ['__proto__']: '123' });
    } finally {
      logSpy.mockRestore();
    }
  });

  it('auto-selects the sole tool when omitted', async () => {
    const toolName = 'list_issues';
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub(
      {
        linear: [
          {
            name: toolName,
            description: 'List issues',
            inputSchema: {
              type: 'object',
              properties: {
                limit: { type: 'number' },
              },
              required: [],
            },
          },
        ],
      },
      {
        definitions: [
          {
            name: 'linear',
            command: { kind: 'stdio', command: 'linear', args: [], cwd: process.cwd() },
            source: { kind: 'local', path: '<test>' },
          },
        ],
      }
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleCall(runtime, ['linear', 'limit=5']);
    expect(callTool).toHaveBeenCalledWith('linear', toolName, expect.objectContaining({ args: { limit: 5 } }));
    logSpy.mockRestore();
  });

  it('keeps every dot after the server name in a tool selector', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      browser: [
        {
          name: 'browser.navigate',
          description: 'Navigate the browser',
          inputSchema: {
            type: 'object',
            properties: {
              url: { type: 'string' },
            },
            required: ['url'],
          },
        },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleCall(runtime, ['browser.browser.navigate', '--url', 'https://example.com']);
    expect(callTool).toHaveBeenCalledWith(
      'browser',
      'browser.navigate',
      expect.objectContaining({ args: { url: 'https://example.com' } })
    );
    logSpy.mockRestore();
  });

  it.each([
    ['--tool', ['linear.list_issues', '--tool', 'create_issue']],
    ['tool=', ['linear.list_issues', 'tool=create_issue']],
  ])('lets %s override the tool of a configured server.tool selector', async (_label, argv) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      linear: [{ name: 'list_issues' }, { name: 'create_issue' }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleCall(runtime, argv);
    expect(callTool).toHaveBeenCalledWith('linear', 'create_issue', expect.anything());
    logSpy.mockRestore();
  });

  it('keeps the selector tool when a bare positional follows a server.tool selector', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      linear: [
        { name: 'list_issues', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
        { name: 'create_issue' },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleCall(runtime, ['linear.list_issues', 'create_issue']);
    expect(callTool).toHaveBeenCalledWith(
      'linear',
      'list_issues',
      expect.objectContaining({ args: { query: 'create_issue' } })
    );
    logSpy.mockRestore();
  });

  it('restores numeric-looking key=value args to schema-declared strings', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool, listTools } = createRuntimeStub({
      slack: [
        {
          name: 'conversations_replies',
          inputSchema: {
            type: 'object',
            properties: {
              channel_id: { type: 'string' },
              thread_ts: { type: 'string' },
              latest: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              limit: { type: 'number' },
            },
            required: ['channel_id', 'thread_ts'],
          },
        },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, [
      'slack.conversations_replies',
      'channel_id=C1234567890',
      'thread_ts=1234567890.123456',
      'latest=1234567899.987654',
      'limit=1',
    ]);

    expect(callTool).toHaveBeenCalledWith(
      'slack',
      'conversations_replies',
      expect.objectContaining({
        args: {
          channel_id: 'C1234567890',
          thread_ts: '1234567890.123456',
          latest: '1234567899.987654',
          limit: 1,
        },
      })
    );
    expect(listTools).toHaveBeenCalledWith('slack', {
      autoAuthorize: true,
      includeSchema: true,
      allowCachedAuth: true,
      disableOAuth: undefined,
    });
    logSpy.mockRestore();
  });

  it('restores boolean, null, and JSON-looking args to schema-declared strings', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [
        {
          name: 'echo',
          inputSchema: {
            type: 'object',
            properties: {
              mode: { type: 'string', enum: ['none', 'auto'] },
              text: { type: 'string' },
              payload: { type: 'string' },
              items: { type: 'string' },
              enabled: { type: 'boolean' },
              latest: { type: ['string', 'null'] },
              filter: { anyOf: [{ type: 'string' }, { type: 'object' }] },
              limit: { type: 'number' },
            },
          },
        },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, [
      'demo.echo',
      'mode=none',
      '--text',
      'true',
      'payload={"a":1}',
      'items=[1,2]',
      'enabled=true',
      'latest=null',
      'filter={"a":1}',
      'limit=1',
    ]);

    expect(callTool).toHaveBeenCalledWith(
      'demo',
      'echo',
      expect.objectContaining({
        args: {
          mode: 'none',
          text: 'true',
          payload: '{"a":1}',
          items: '[1,2]',
          enabled: true,
          latest: null,
          filter: { a: 1 },
          limit: 1,
        },
      })
    );
    logSpy.mockRestore();
  });

  it.each([
    [['demo.echo', '--value', 'none', '--args', '{"value":42}'], { value: 42 }],
    [['demo.echo', '--value', '5', '--args', '{"value":42}'], { value: 42 }],
    [['demo.echo', '--args', '{"value":42}', '--value', 'none'], { value: 'none' }],
    [['demo.echo', '--tags', 'x', '--args', '{"tags":"y"}'], { tags: 'y' }],
    [['demo.echo', '--tags=x', 'tags=y'], { tags: 'y' }],
    [['demo.echo', '--tags=x', '--no-coerce', '--tags=y'], { tags: 'y' }],
    [['demo.echo', '--tags=x', '--raw-strings', '--tags=y'], { tags: 'y' }],
    [['demo.echo', '--tags=x', '--tags=y'], { tags: ['y'] }],
    [['--value', 'none', 'demo.echo(value: 42)'], { value: 42 }],
  ])('uses the replacement argument without stale schema hints: %j', async (argv, expected) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [
        {
          name: 'echo',
          inputSchema: {
            type: 'object',
            properties: {
              value: { type: ['string', 'number'] },
              tags: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, argv);

    expect(callTool).toHaveBeenCalledWith('demo', 'echo', expect.objectContaining({ args: expected }));
    logSpy.mockRestore();
  });

  it.each([
    ['anyOf', { anyOf: [{ type: 'array' }], allOf: [{ maxItems: 2 }] }],
    ['oneOf', { oneOf: [{ type: 'array' }], allOf: [{ maxItems: 2 }] }],
  ])('wraps array-only %s values despite an unconstrained sibling', async (_label, descriptor) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [{ name: 'echo', inputSchema: { type: 'object', properties: { value: descriptor } } }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleCall(runtime, ['demo.echo', '--value', 'alpha']);
      expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ value: ['alpha'] });
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([
    ['enum', { anyOf: [{ type: 'string' }, { enum: ['auto'] }] }],
    ['const', { anyOf: [{ type: 'string' }, { const: 'auto' }] }],
  ])('restores null-looking strings when every %s union branch excludes null', async (_label, descriptor) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [{ name: 'echo', inputSchema: { type: 'object', properties: { value: descriptor } } }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleCall(runtime, ['demo.echo', 'value=null']);
      expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ value: 'null' });
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([
    ['enum', { enum: [1, 'auto'] }, 1],
    ['anyOf const', { anyOf: [{ const: 1 }, { const: 'auto' }] }, 1],
    ['oneOf const', { oneOf: [{ const: 1 }, { const: 'auto' }] }, 1],
    ['matching enum', { enum: [1, '1'] }, '1'],
    ['matching const', { anyOf: [{ const: 1 }, { const: '1' }] }, '1'],
    ['declared string type', { type: ['number', 'string'] }, '1'],
  ])('restores numeric spelling only when the raw string is accepted by %s', async (_label, descriptor, expected) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [{ name: 'echo', inputSchema: { type: 'object', properties: { value: descriptor } } }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleCall(runtime, ['demo.echo', 'value=1']);
      expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ value: expected });
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([
    ['enum', { enum: ['auto', null] }],
    ['const', { anyOf: [{ type: 'string' }, { const: null }] }],
    ['reference', { anyOf: [{ type: 'string' }, { $ref: '#/$defs/value' }] }],
    ['unconstrained branch', { anyOf: [{ type: 'string' }, {}] }],
  ])('preserves parsed null when allowed or unresolved by %s', async (_label, descriptor) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [{ name: 'echo', inputSchema: { type: 'object', properties: { value: descriptor } } }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleCall(runtime, ['demo.echo', 'value=null']);
      expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ value: null });
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([
    ['direct type', { type: 'string', allOf: [{ type: 'array' }] }],
    ['union', { anyOf: [{ type: 'string' }], allOf: [{ type: 'array' }] }],
  ])('does not restore strings when a conjunctive sibling rejects the %s', async (_label, descriptor) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      demo: [{ name: 'echo', inputSchema: { type: 'object', properties: { value: descriptor } } }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await handleCall(runtime, ['demo.echo', 'value=null']);
      expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ value: null });
    } finally {
      logSpy.mockRestore();
    }
  });

  it('wraps bare long-flag strings when the schema declares an array', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool, listTools } = createRuntimeStub({
      email: [
        {
          name: 'send_email',
          inputSchema: {
            type: 'object',
            properties: {
              to: { type: 'array', items: { type: 'string' } },
              subject: { type: 'string' },
            },
            required: ['to', 'subject'],
          },
        },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['email.send_email', '--to', 'miguel@example.com', '--subject', 'Test']);

    expect(callTool).toHaveBeenCalledWith(
      'email',
      'send_email',
      expect.objectContaining({
        args: {
          to: ['miguel@example.com'],
          subject: 'Test',
        },
      })
    );
    expect(listTools).toHaveBeenCalledWith('email', {
      autoAuthorize: true,
      includeSchema: true,
      allowCachedAuth: true,
      disableOAuth: undefined,
    });
    logSpy.mockRestore();
  });

  it('rejects undeclared long flags after metadata lookup without dispatching a tool call', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool, listTools } = createRuntimeStub({
      email: [
        {
          name: 'send_email',
          inputSchema: {
            type: 'object',
            properties: { subject: { type: 'string' } },
          },
        },
      ],
    });

    await expect(handleCall(runtime, ['email.send_email', '--bogus', 'Test'])).rejects.toThrow(
      "Unknown flag '--bogus' passed to call command."
    );

    expect(listTools).toHaveBeenCalledWith('email', {
      autoAuthorize: true,
      includeSchema: true,
      allowCachedAuth: true,
      disableOAuth: undefined,
    });
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each([
    { args: [], expected: {}, includeSchema: false },
    { args: ['--query', '042'], expected: { query: '042' }, includeSchema: true },
    { args: ['--', '042'], expected: { query: '042' }, includeSchema: true },
  ])('lists tools once when inferring a single tool with $args', async ({ args, expected, includeSchema }) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool, listTools } = createRuntimeStub({
      demo: [{ name: 'search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await handleCall(runtime, ['--server', 'demo', ...args]);
      expect(callTool).toHaveBeenCalledWith('demo', 'search', expect.objectContaining({ args: expected }));
      expect(listTools).toHaveBeenCalledExactlyOnceWith('demo', expect.objectContaining({ includeSchema }));
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each(['--args', '--params'] as const)('forwards JSON arguments supplied via %s', async (flag) => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool, listTools } = createRuntimeStub({
      linear: [
        {
          name: 'list_issues',
          inputSchema: {
            type: 'object',
            properties: {
              limit: { type: 'number' },
            },
          },
        },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.list_issues', flag, '{"limit":5}']);

    expect(callTool).toHaveBeenCalledWith('linear', 'list_issues', expect.objectContaining({ args: { limit: 5 } }));
    expect(listTools).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it('marks MCP isError tool results as process failures', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const { handleCall } = await cliModulePromise;
      const { runtime, callTool } = createRuntimeStub({
        linear: [{ name: 'explode', inputSchema: { type: 'object', properties: {} } }],
      });
      callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Unknown resource' }], isError: true });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await handleCall(runtime, ['linear.explode']);

      expect(process.exitCode).toBe(1);
      logSpy.mockRestore();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('auto-corrects near-miss tool names returned as MCP isError content', async () => {
    const { handleCall } = await cliModulePromise;
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'Unknown tool: read_wiki_structur' }], isError: true })
      .mockResolvedValueOnce({ ok: true });
    const listTools = vi.fn().mockResolvedValue([{ name: 'read_wiki_structure' }]);
    const runtime = {
      callTool,
      listTools,
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<(typeof import('../src/runtime.js'))['createRuntime']>>;

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['deepwiki.read_wiki_structur']);

    const notes = logSpy.mock.calls.map((call) => call.join(' '));
    expect(notes.some((line) => line.includes('Auto-corrected tool call to deepwiki.read_wiki_structure'))).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(callTool).toHaveBeenNthCalledWith(
      1,
      'deepwiki',
      'read_wiki_structur',
      expect.objectContaining({ args: {} })
    );
    expect(callTool).toHaveBeenNthCalledWith(
      2,
      'deepwiki',
      'read_wiki_structure',
      expect.objectContaining({ args: {} })
    );

    logSpy.mockRestore();
  });

  it('keeps auto-correct diagnostics off stdout for JSON output', async () => {
    const { handleCall } = await cliModulePromise;
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ content: [{ type: 'text', text: 'Unknown tool: read_wiki_structur' }], isError: true })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] });
    const listTools = vi.fn().mockResolvedValue([{ name: 'read_wiki_structure' }]);
    const runtime = {
      callTool,
      listTools,
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<(typeof import('../src/runtime.js'))['createRuntime']>>;

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handleCall(runtime, ['deepwiki.read_wiki_structur', '--output', 'json']);

    expect(errorSpy.mock.calls.map((call) => call.join(' ')).join('\n')).toContain(
      'Auto-corrected tool call to deepwiki.read_wiki_structure'
    );
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(logSpy.mock.calls[0]?.[0]?.toString() ?? '{}')).toEqual({ ok: true });

    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('still requires an explicit tool when multiple are available', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub(
      {
        linear: [
          { name: 'list_issues', inputSchema: {} },
          { name: 'create_issue', inputSchema: {} },
        ],
      },
      {
        definitions: [
          {
            name: 'linear',
            command: { kind: 'stdio', command: 'linear', args: [], cwd: process.cwd() },
            source: { kind: 'local', path: '<test>' },
          },
        ],
      }
    );
    await expect(handleCall(runtime, ['linear'])).rejects.toThrow(
      'Missing tool name. Provide it via <server>.<tool> or --tool.'
    );
    expect(callTool).not.toHaveBeenCalled();
  });

  it('runs quoted stdio commands without --stdio and infers the tool automatically', async () => {
    const command = 'npx -y vercel-domains-mcp';
    const { name: adhocName } = resolveEphemeralServer({ stdioCommand: command });
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({
      [adhocName]: [
        {
          name: 'getDomainAvailability',
          inputSchema: {
            type: 'object',
            properties: { domain: { type: 'string' } },
            required: ['domain'],
          },
        },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleCall(runtime, [command, 'domain=answeroverflow.com']);
    expect(callTool).toHaveBeenCalledWith(
      adhocName,
      'getDomainAvailability',
      expect.objectContaining({
        args: { domain: 'answeroverflow.com' },
      })
    );
    logSpy.mockRestore();
  });

  it('calls configured HTTP servers by server.tool selector', async () => {
    const { handleCall } = await cliModulePromise;
    const definition: ServerDefinition = {
      name: 'xhs',
      command: { kind: 'http', url: new URL('http://127.0.0.1:18060/mcp') },
      source: { kind: 'local', path: '<test>' },
    };
    const { runtime, callTool, registerDefinition } = createRuntimeStub(
      {
        xhs: [{ name: 'check_login_status', inputSchema: { type: 'object', properties: {} } }],
      },
      { definitions: [definition] }
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['xhs.check_login_status']);

    expect(callTool).toHaveBeenCalledWith(
      'xhs',
      'check_login_status',
      expect.objectContaining({
        args: {},
      })
    );
    expect(registerDefinition).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it('splits server.tool selectors before calling ad-hoc HTTP servers', async () => {
    const httpUrl = 'http://127.0.0.1:18060/mcp';
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool, registerDefinition } = createRuntimeStub({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['xhs.check_login_status', '--http-url', httpUrl, '--allow-http']);

    expect(callTool).toHaveBeenCalledWith(
      'xhs',
      'check_login_status',
      expect.objectContaining({
        args: {},
      })
    );
    expect(registerDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'xhs' }),
      expect.objectContaining({ overwrite: true })
    );
    logSpy.mockRestore();
  });

  it('splits server.tool selectors when ad-hoc HTTP servers also use --name', async () => {
    const httpUrl = 'http://127.0.0.1:18060/mcp';
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool, registerDefinition } = createRuntimeStub({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['xhs.check_login_status', '--http-url', httpUrl, '--allow-http', '--name', 'xhs']);

    expect(callTool).toHaveBeenCalledWith(
      'xhs',
      'check_login_status',
      expect.objectContaining({
        args: {},
      })
    );
    expect(registerDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'xhs' }),
      expect.objectContaining({ overwrite: true })
    );
    logSpy.mockRestore();
  });

  it('uses the server prefix as the ad-hoc name when --tool overrides a qualified selector', async () => {
    const httpUrl = 'http://127.0.0.1:18060/mcp';
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool, registerDefinition } = createRuntimeStub({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, [
      'xhs.selector_tool',
      '--http-url',
      httpUrl,
      '--allow-http',
      '--tool',
      'check_login_status',
    ]);

    expect(callTool).toHaveBeenCalledWith(
      'xhs',
      'check_login_status',
      expect.objectContaining({
        args: {},
      })
    );
    expect(registerDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'xhs' }),
      expect.objectContaining({ overwrite: true })
    );
    logSpy.mockRestore();
  });

  it('honors explicit literal dotted tool names for named ad-hoc HTTP servers', async () => {
    const httpUrl = 'http://127.0.0.1:18060/mcp';
    const { handleCall } = await cliModulePromise;
    const { runtime, callTool } = createRuntimeStub({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, [
      '--http-url',
      httpUrl,
      '--allow-http',
      '--name',
      'xhs',
      '--tool',
      'xhs.check_login_status',
    ]);

    expect(callTool).toHaveBeenCalledWith(
      'xhs',
      'xhs.check_login_status',
      expect.objectContaining({
        args: {},
      })
    );
    logSpy.mockRestore();
  });

  it('aborts long-running tools when the timeout elapses', async () => {
    vi.useFakeTimers();
    try {
      const { handleCall } = await cliModulePromise;
      const close = vi.fn().mockResolvedValue(undefined);
      const runtime = {
        callTool: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve('done'), 1000);
          }),
        close,
      };
      const promise = handleCall(runtime as never, ['chrome-devtools.list_pages', '--timeout', '10']);
      const expectation = expect(promise).rejects.toThrow('Call to chrome-devtools.list_pages timed out after 10ms.');
      await vi.runOnlyPendingTimersAsync();
      await expectation;
      expect(close).toHaveBeenCalledWith('chrome-devtools');
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-corrects near-miss tool names', async () => {
    const { handleCall } = await cliModulePromise;
    const callTool = vi
      .fn()
      .mockRejectedValueOnce(new Error('MCP error -32602: Tool listIssues not found'))
      .mockResolvedValueOnce({ ok: true });
    const listTools = vi.fn().mockResolvedValue([{ name: 'list_issues' }]);
    const runtime = {
      callTool,
      listTools,
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<(typeof import('../src/runtime.js'))['createRuntime']>>;

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.listIssues']);

    const notes = logSpy.mock.calls.map((call) => call.join(' '));
    expect(notes.some((line) => line.includes('Auto-corrected tool call to linear.list_issues'))).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(callTool).toHaveBeenNthCalledWith(1, 'linear', 'listIssues', expect.objectContaining({ args: {} }));
    expect(callTool).toHaveBeenNthCalledWith(2, 'linear', 'list_issues', expect.objectContaining({ args: {} }));
    expect(listTools).toHaveBeenCalledWith('linear', {
      autoAuthorize: true,
      includeSchema: false,
      allowCachedAuth: true,
      disableOAuth: undefined,
    });

    logSpy.mockRestore();
  });

  it('suggests similar tool names when the match is uncertain', async () => {
    const { handleCall } = await cliModulePromise;
    const callTool = vi.fn().mockRejectedValue(new Error('MCP error -32602: Tool listIssues not found'));
    const listTools = vi.fn().mockResolvedValue([{ name: 'list_issue_statuses' }]);
    const runtime = {
      callTool,
      listTools,
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<(typeof import('../src/runtime.js'))['createRuntime']>>;

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(handleCall(runtime, ['linear.listIssues'])).rejects.toThrow('listIssues not found');

    const messages = errorSpy.mock.calls.map((call) => call.join(' '));
    expect(messages.some((line) => line.includes('Did you mean linear.list_issue_statuses'))).toBe(true);

    errorSpy.mockRestore();
  });

  it("falls back to 'list' output when calling a missing help tool", async () => {
    const listModule = await import('../src/cli/list-command.js');
    const listSpy = vi.spyOn(listModule, 'handleList').mockResolvedValue(undefined);
    const { handleCall } = await cliModulePromise;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const definition: ServerDefinition = {
      name: 'chrome-devtools',
      description: 'Chrome DevTools MCP server',
      command: { kind: 'stdio', command: 'chrome-devtools', args: [], cwd: process.cwd() },
      source: { kind: 'local', path: '<test>' },
    };
    const { runtime, callTool } = createRuntimeStub(
      {
        'chrome-devtools': [
          {
            name: 'take_snapshot',
            description: 'Takes a snapshot.',
            inputSchema: {
              type: 'object',
              properties: { url: { type: 'string' } },
              required: ['url'],
            },
          },
        ],
      },
      { definitions: [definition] }
    );

    try {
      await handleCall(runtime, ['chrome-devtools.help']);
      expect(listSpy).toHaveBeenNthCalledWith(1, runtime, ['chrome-devtools']);
      expect(
        logSpy.mock.calls.some((call) => call.some((line) => line.includes("does not expose a 'help' tool")))
      ).toBe(true);
      logSpy.mockClear();
      await handleCall(runtime, ['chrome-devtools.help', '--output', 'json']);
      expect(listSpy).toHaveBeenNthCalledWith(2, runtime, ['chrome-devtools', '--json']);
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('reuses discovery when a missing help tool falls back to a listing', async () => {
    const { handleCall } = await cliModulePromise;
    const { runtime, listTools, callTool } = createRuntimeStub(
      { demo: [{ name: 'search' }] },
      {
        definitions: [{ name: 'demo', command: { kind: 'http', url: new URL('https://example.test/mcp') } }],
      }
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await handleCall(runtime, ['demo.help', '--no-oauth']);
      expect(listTools).toHaveBeenCalledExactlyOnceWith('demo', {
        includeSchema: true,
        autoAuthorize: false,
        allowCachedAuth: true,
        disableOAuth: true,
      });
      expect(callTool).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('function search('));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('treats list_tools selector as a shortcut for mcporter list', async () => {
    const listModule = await import('../src/cli/list-command.js');
    const listSpy = vi.spyOn(listModule, 'handleList').mockResolvedValue(undefined);
    const { handleCall } = await cliModulePromise;
    const definition: ServerDefinition = {
      name: 'chrome-devtools',
      description: 'Chrome DevTools MCP server',
      command: { kind: 'stdio', command: 'chrome-devtools', args: [], cwd: process.cwd() },
      source: { kind: 'local', path: '<test>' },
    };
    const { runtime, callTool } = createRuntimeStub({ 'chrome-devtools': [] }, { definitions: [definition] });

    try {
      await handleCall(runtime, ['chrome-devtools.list_tools']);
      await handleCall(runtime, ['chrome-devtools.list_tools', '--output', 'json']);
      expect(listSpy).toHaveBeenNthCalledWith(1, runtime, ['chrome-devtools']);
      expect(listSpy).toHaveBeenNthCalledWith(2, runtime, ['chrome-devtools', '--json']);
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });
});

function createRuntimeStub(
  toolCatalog: Record<
    string,
    Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
    }>
  >,
  options: { definitions?: ServerDefinition[] } = {}
): {
  runtime: Awaited<ReturnType<(typeof import('../src/runtime.js'))['createRuntime']>>;
  callTool: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
  registerDefinition: ReturnType<typeof vi.fn>;
} {
  const definitions = new Map<string, ServerDefinition>();
  for (const entry of options.definitions ?? []) {
    definitions.set(entry.name, entry);
  }
  const callTool = vi.fn().mockResolvedValue({ ok: true });
  const listTools = vi.fn().mockImplementation(async (server: string) => {
    const tools = toolCatalog[server];
    if (!tools) {
      throw new Error(`Unknown MCP server '${server}'.`);
    }
    return tools;
  });
  const close = vi.fn().mockResolvedValue(undefined);
  const registerDefinition = vi.fn().mockImplementation((definition: ServerDefinition) => {
    definitions.set(definition.name, definition);
  });
  const runtime = {
    getDefinitions: () => [...definitions.values()],
    getDefinition: vi.fn().mockImplementation((name: string) => {
      const definition = definitions.get(name);
      if (!definition) {
        throw new Error(`Unknown MCP server '${name}'.`);
      }
      return definition;
    }),
    registerDefinition,
    listTools,
    callTool,
    close,
  } as unknown as Awaited<ReturnType<(typeof import('../src/runtime.js'))['createRuntime']>>;
  return { runtime, callTool, listTools, registerDefinition };
}
