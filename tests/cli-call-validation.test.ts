import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleCall } from '../src/cli/call-command.js';
import type { Runtime } from '../src/runtime.js';

function runtimeWith(tools: unknown[] | (() => Promise<unknown[]>)): {
  runtime: Runtime;
  callTool: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
} {
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  const listTools = vi.fn(typeof tools === 'function' ? tools : async () => tools);
  return {
    runtime: { callTool, listTools, close: vi.fn().mockResolvedValue(undefined) } as unknown as Runtime,
    callTool,
    listTools,
  };
}

describe('CLI call positional and schema validation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it.each([
    [
      'unavailable metadata',
      () => Promise.reject(new Error('discovery failed')),
      'Unable to load tool metadata; name positional arguments explicitly',
    ],
    ['an unknown tool', [], "Unknown tool 'search' on server 'linear'"],
    ['a missing input schema', [{ name: 'search' }], "Tool 'search' does not expose an input schema"],
    [
      'a parameterless tool',
      [{ name: 'search', inputSchema: { type: 'object', properties: {} } }],
      "Tool 'search' has no declared parameters",
    ],
    [
      'too many values',
      [
        {
          name: 'search',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        },
      ],
      'Too many positional arguments (2) supplied; only 1 parameter remain on search',
    ],
  ])('rejects positional arguments with %s', async (_case, tools, message) => {
    const { runtime, callTool } = runtimeWith(tools as unknown[] | (() => Promise<unknown[]>));

    await expect(handleCall(runtime, ['linear.search("one", "two")'])).rejects.toThrow(message as string);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('maps positional values around explicitly named fields in schema order', async () => {
    const { runtime, callTool } = runtimeWith([
      {
        name: 'search',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' }, limit: { type: 'number' }, cursor: { type: 'string' } },
          required: ['query'],
        },
      },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.search', 'cursor=next', 'bug']);

    expect(callTool).toHaveBeenCalledWith(
      'linear',
      'search',
      expect.objectContaining({ args: { query: 'bug', cursor: 'next' } })
    );
  });

  it('uses composed schemas to restore string ids and wrap array flags', async () => {
    const { runtime, callTool } = runtimeWith([
      {
        name: 'update',
        inputSchema: {
          type: 'object',
          properties: {
            issueId: { oneOf: [{ type: 'null' }, { type: 'string' }] },
            labels: { allOf: [{ type: ['array', 'null'], items: { type: 'string' } }] },
            count: { type: 'number' },
          },
        },
      },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.update', '--issue-id', '1234567890123', '--labels', 'bug', '--count', '5']);

    expect(callTool).toHaveBeenCalledWith(
      'linear',
      'update',
      expect.objectContaining({ args: { issueId: '1234567890123', labels: ['bug'], count: 5 } })
    );
  });

  it('keeps scalar-looking long flags as single string array items', async () => {
    const { runtime, callTool } = runtimeWith([
      {
        name: 'lookup',
        inputSchema: {
          type: 'object',
          properties: {
            ids: { type: 'array', items: { type: 'string' } },
            tags: { type: 'array', items: { type: 'string' } },
            modes: { type: 'array', items: { type: 'string' } },
            enabled: { type: ['array', 'boolean'], items: { type: 'string' } },
          },
        },
      },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['demo.lookup', '--ids', '42', '--tags=false', '--modes', 'none', '--enabled', 'true']);

    expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ ids: ['42'], tags: ['false'], modes: ['none'], enabled: true });
  });

  it.each([
    { schema: { type: 'array', items: { type: 'string' } }, raw: '9007199254740992' },
    { schema: { allOf: [{ type: 'array', items: { type: 'string' } }] }, raw: '42' },
    { schema: { allOf: [{ type: 'array' }, { items: { type: 'string' } }] }, raw: '9007199254740992' },
  ])('wraps scalar long flags for string arrays: $raw with $schema', async ({ schema, raw }) => {
    const { runtime, callTool } = runtimeWith([
      { name: 'lookup', inputSchema: { type: 'object', properties: { ids: schema } } },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['demo.lookup', '--ids', raw]);

    expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ ids: [raw] });
  });

  it('preserves accepted scalars and explicit arrays with composed schemas', async () => {
    const strings = { type: 'array', items: { type: 'string' } };
    const { runtime, callTool } = runtimeWith([
      {
        name: 'lookup',
        inputSchema: {
          type: 'object',
          properties: {
            ids: { anyOf: [strings, { type: 'integer' }] },
            enabled: { allOf: [{ type: ['boolean', 'array'], items: { type: 'string' } }] },
            modes: { anyOf: [strings, { type: 'null' }] },
            tags: strings,
          },
        },
      },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, [
      'demo.lookup',
      '--ids',
      '42',
      '--enabled',
      'false',
      '--modes',
      'none',
      '--tags',
      '["a","b"]',
    ]);

    expect(callTool.mock.calls[0]?.[2]?.args).toEqual({ ids: 42, enabled: false, modes: null, tags: ['a', 'b'] });
  });

  it.each(['[9007199254740992]', '{"id":9007199254740992}'])(
    'keeps precision errors for structured JSON passed to a string array: %s',
    async (raw) => {
      const { runtime, callTool } = runtimeWith([
        {
          name: 'lookup',
          inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } } },
        },
      ]);

      await expect(handleCall(runtime, ['demo.lookup', '--ids', raw])).rejects.toThrow('Unsupported numeric precision');
      expect(callTool).not.toHaveBeenCalled();
    }
  );

  it('does not reinterpret scalar flags when the advertised schema is incompatible', async () => {
    const { runtime, callTool } = runtimeWith([
      {
        name: 'update',
        inputSchema: {
          type: 'object',
          properties: { count: { type: 'number' }, label: { type: ['string', 'null'] } },
        },
      },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.update', '--count', '5', '--label', 'bug']);

    expect(callTool).toHaveBeenCalledWith(
      'linear',
      'update',
      expect.objectContaining({ args: { count: 5, label: 'bug' } })
    );
  });

  it.each(['key=value', 'long flag'])(
    'preserves an object accepted by a referenced alternative via %s',
    async (form) => {
      const { runtime, callTool } = runtimeWith([
        {
          name: 'update',
          inputSchema: {
            type: 'object',
            $defs: { Filter: { type: 'object', properties: { active: { type: 'boolean' } } } },
            properties: {
              filter: { anyOf: [{ type: 'string', enum: ['auto'] }, { $ref: '#/$defs/Filter' }] },
            },
          },
        },
      ]);
      vi.spyOn(console, 'log').mockImplementation(() => {});

      const argv = form === 'key=value' ? ['filter={"active":true}'] : ['--filter', '{"active":true}'];
      await handleCall(runtime, ['linear.update', ...argv]);

      expect(callTool).toHaveBeenCalledWith(
        'linear',
        'update',
        expect.objectContaining({ args: { filter: { active: true } } })
      );
    }
  );

  it('does not wrap a string when a referenced alternative may accept it', async () => {
    const { runtime, callTool } = runtimeWith([
      {
        name: 'update',
        inputSchema: {
          type: 'object',
          $defs: { Label: { type: 'string' } },
          properties: { labels: { anyOf: [{ type: 'array' }, { $ref: '#/$defs/Label' }] } },
        },
      },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.update', '--labels', 'bug']);

    expect(callTool).toHaveBeenCalledWith('linear', 'update', expect.objectContaining({ args: { labels: 'bug' } }));
  });

  it('wraps an array flag when allOf also contains a typeless refinement', async () => {
    const { runtime, callTool } = runtimeWith([
      {
        name: 'update',
        inputSchema: {
          type: 'object',
          properties: { labels: { allOf: [{ type: 'array' }, { maxItems: 2 }] } },
        },
      },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.update', '--labels', 'bug']);

    expect(callTool).toHaveBeenCalledWith('linear', 'update', expect.objectContaining({ args: { labels: ['bug'] } }));
  });

  it.each([
    {
      schema: { labels: { type: 'array', anyOf: [{ maxItems: 2 }] } },
      argv: ['--labels', 'bug'],
      args: { labels: ['bug'] },
    },
    {
      schema: { mode: { type: 'string', anyOf: [{ maxLength: 8 }] } },
      argv: ['mode=none'],
      args: { mode: 'none' },
    },
  ])('honors explicit types beside typeless refinements: $argv', async ({ schema, argv, args }) => {
    const { runtime, callTool } = runtimeWith([
      { name: 'update', inputSchema: { type: 'object', properties: schema } },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.update', ...argv]);

    expect(callTool).toHaveBeenCalledWith('linear', 'update', expect.objectContaining({ args }));
  });

  it('treats a false union branch as a definite type rejection', async () => {
    const { runtime, callTool } = runtimeWith([
      {
        name: 'update',
        inputSchema: {
          type: 'object',
          properties: { mode: { anyOf: [{ type: 'string' }, false] } },
        },
      },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleCall(runtime, ['linear.update', 'mode=none']);

    expect(callTool).toHaveBeenCalledWith('linear', 'update', expect.objectContaining({ args: { mode: 'none' } }));
  });

  it('rejects long tool flags when metadata cannot establish a declared option', async () => {
    const { runtime, callTool } = runtimeWith(() => Promise.reject(new Error('discovery failed')));

    await expect(handleCall(runtime, ['linear.update', '--label', 'bug'])).rejects.toThrow(
      "Unable to validate flag '--label' because linear.update did not provide usable tool metadata"
    );
    expect(callTool).not.toHaveBeenCalled();
  });

  it('reports STDIO process exits with code and signal details', async () => {
    const { runtime, callTool } = runtimeWith([]);
    callTool.mockRejectedValue(new Error('STDIO transport exited with code 2 (signal SIGTERM)'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(handleCall(runtime, ['local.run'])).rejects.toThrow('exited with code 2');

    expect(errorSpy.mock.calls.map((call) => call.join(' ')).join('\n')).toContain(
      'STDIO server for local exited with code 2 (signal SIGTERM)'
    );
  });

  it('does not auto-correct a rejection naming a different tool', async () => {
    const { runtime, callTool, listTools } = runtimeWith([{ name: 'right_tool' }]);
    callTool.mockRejectedValue('Unknown tool: entirely_different');

    await expect(handleCall(runtime, ['linear.wrong_tool'])).rejects.toBe('Unknown tool: entirely_different');
    expect(listTools).not.toHaveBeenCalled();
  });
});
