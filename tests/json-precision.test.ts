import { describe, expect, it } from 'vitest';
import { createCallResult } from '../src/result-utils.js';
import {
  assertSupportedNumbers,
  normalizeSupportedJson,
  parseJsonWithPrecision,
  parseNumberWithPrecision,
} from '../src/json-precision.js';
import { parseMcpJson } from '@modelcontextprotocol/client/precision';
import { coerceValue, DeferredNumericLiteral } from '../src/cli/call-argument-values.js';
import { parseCallExpressionFragment } from '../src/cli/call-expression-parser.js';
import { parseCallArguments } from '../src/cli/call-arguments.js';
import { DaemonClient } from '../src/daemon/client.js';

describe('supported numeric precision', () => {
  it('never settles a request with a response ID that only becomes valid through rounding', () => {
    expect(() => parseMcpJson('{"jsonrpc":"2.0","id":0.99999999999999999,"result":{}}')).toThrow(
      'Unsupported numeric precision'
    );
    expect(parseMcpJson('{"jsonrpc":"2.0","id":1,"result":{"x":0.99999999999999999}}')).toMatchObject({
      id: 1,
      error: { data: { code: 'UNSUPPORTED_NUMERIC_PRECISION' } },
    });
  });

  it('preserves valid replies beside unsupported batch members', () => {
    const errors: Error[] = [];
    expect(
      parseMcpJson(
        '[{"jsonrpc":"2.0","id":1,"result":{"ok":true}},{"jsonrpc":"2.0","id":2,"result":{"x":9007199254740993}},{"jsonrpc":"2.0","id":0.99999999999999999,"result":{}}]',
        (error) => errors.push(error)
      )
    ).toEqual([
      { jsonrpc: '2.0', id: 1, result: { ok: true } },
      {
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32099, message: expect.any(String), data: { code: 'UNSUPPORTED_NUMERIC_PRECISION' } },
      },
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('Unsupported numeric precision');
  });

  it('normalizes omission and custom boxed-number coercion exactly once', () => {
    let calls = 0;
    expect(
      normalizeSupportedJson(
        {
          toJSON(key: string) {
            calls++;
            expect(key).toBe('args');
            return undefined;
          },
        },
        'args'
      )
    ).toBeUndefined();
    expect(calls).toBe(1);
    const number = new Number(1);
    number.valueOf = () => 2;
    expect(normalizeSupportedJson({ number })).toEqual({ number: 2 });
    number.valueOf = () => Infinity;
    expect(() => normalizeSupportedJson({ number })).toThrow('Unsupported numeric precision');
  });
  it.each([
    '730027840032501799',
    '-730027840032501799',
    '9007199254740992',
    '9.007199254740992e15',
    '0.1234567890123456789',
    '1e309',
    '1e-999',
  ])('rejects unsupported JSON number %s', (source) => {
    expect(() => parseJsonWithPrecision(`{"nested":[${source}]}`)).toThrow('Unsupported numeric precision');
    expect(() => parseNumberWithPrecision(source)).toThrow('Unsupported numeric precision');
  });

  it.each(['0', '-0', '9007199254740991', '-9007199254740991', '0.1', '1.2300', '1e3', '5e-324'])(
    'accepts round-tripping number %s',
    (source) => {
      expect(parseNumberWithPrecision(source)).toBe(Number(source));
    }
  );

  it('never interprets digits inside strings and leaves malformed JSON as a syntax error', () => {
    expect(parseJsonWithPrecision('{"id":"730027840032501799","quote":"\\\"12345678901234567890"}')).toEqual({
      id: '730027840032501799',
      quote: '"12345678901234567890',
    });
    expect(() => parseJsonWithPrecision('{broken')).toThrow(SyntaxError);
  });

  it('supports existing explicit numeric literal spellings and scans long decimals', () => {
    for (const [source, value] of [
      ['1.', 1],
      ['1.e3', 1000],
      ['.1', 0.1],
      ['0x10', 16],
    ] as const) {
      expect(parseNumberWithPrecision(source)).toBe(value);
    }
    expect(() => parseJsonWithPrecision(`1.${'0'.repeat(20_000)}1`)).toThrow('Unsupported numeric precision');
  });

  it('preserves a large identifier that is already a structured string', () => {
    expect(createCallResult({ structuredContent: '730027840032501799' }).json()).toBe('730027840032501799');
    expect(() => createCallResult({ structuredContent: { id: Number.MAX_SAFE_INTEGER + 1 } }).json()).toThrow(
      'Unsupported numeric precision'
    );
  });

  it('rejects unsupported numbers in already-decoded typed JSON entries', () => {
    for (const value of [Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]) {
      for (const field of ['json', 'data']) {
        const result = createCallResult({ content: [{ type: 'json', [field]: { id: value } }] });
        expect(() => result.json()).toThrow('Unsupported numeric precision');
        expect(() =>
          createCallResult({ content: [{ type: 'json', [field]: { toJSON: () => ({ id: value }) } }] }).json()
        ).toThrow('Unsupported numeric precision');
      }
    }
  });

  it('preserves text and raw output but rejects lossy JSON decoding', () => {
    const text = '{"id":730027840032501799}';
    const raw = { content: [{ type: 'text', text }] };
    const result = createCallResult(raw);
    expect(result.raw).toBe(raw);
    expect(result.text()).toBe(text);
    expect(() => result.json()).toThrow('Unsupported numeric precision');
    expect(createCallResult({ content: [{ type: 'text', text: '{"id":"730027840032501799"}' }] }).json()).toEqual({
      id: '730027840032501799',
    });
  });

  it('rejects unsupported numbers in explicit JSON and function-call arguments', () => {
    expect(coerceValue('{"id":730027840032501799}')).toBeInstanceOf(DeferredNumericLiteral);
    expect(() => parseCallArguments(['fixture.read', '--args', '{"id":730027840032501799}'])).toThrow(
      'Unsupported numeric precision'
    );
    expect(() => parseCallExpressionFragment('tool(id: 730027840032501799)')).toThrow('Unsupported numeric precision');
    expect(() => parseCallExpressionFragment('tool(id: -730027840032501799)')).toThrow('Unsupported numeric precision');
    expect(coerceValue('9007199254740992')).toBeInstanceOf(DeferredNumericLiteral);
    expect(coerceValue('730027840032501799', 'raw-strings')).toBe('730027840032501799');
  });

  it('rejects unsafe numeric API inputs without coercing exact string IDs', () => {
    expect(() => assertSupportedNumbers({ nested: [Number.MAX_SAFE_INTEGER + 1] })).toThrow(
      'Unsupported numeric precision'
    );
    expect(() => assertSupportedNumbers({ id: '730027840032501799', value: 0.1 })).not.toThrow();
  });

  it('rejects keep-alive arguments before a daemon socket can serialize them', async () => {
    const client = new DaemonClient({ configPath: '' });
    for (const limit of [Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(client.callTool({ server: 'fixture', tool: 'read', args: { limit } })).rejects.toThrow(
        'Unsupported numeric precision'
      );
      await expect(
        client.callTool({ server: 'fixture', tool: 'read', args: { limit: { toJSON: () => limit } } })
      ).rejects.toThrow('Unsupported numeric precision');
    }
  });
});
