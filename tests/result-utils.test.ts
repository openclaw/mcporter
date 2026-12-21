import { describe, expect, it } from 'vitest';
import { createCallResult, describeConnectionIssue } from '../src/result-utils.js';

describe('result-utils connection helpers', () => {
  it('describes connection issues for offline errors', () => {
    const issue = describeConnectionIssue(new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:9999'));
    expect(issue.kind).toBe('offline');
  });
});

describe('createCallResult text extraction', () => {
  it('extracts text from content array at top level', () => {
    const response = {
      content: [
        {
          type: 'text',
          text: 'Hello World',
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.text()).toBe('Hello World');
  });

  it('preserves empty blocks when joining text and markdown', () => {
    const result = createCallResult({
      content: [
        { type: 'text', text: 'first' },
        { type: 'markdown', text: '' },
        { type: 'text', text: 'last' },
      ],
    });
    expect(result.text()).toBe('first\n\nlast');
    expect(result.markdown()).toBe('');
  });

  it('distinguishes an empty resource from missing text', () => {
    expect(createCallResult({ contents: [{ uri: 'file:///empty', text: '' }] }).text()).toBe('');
    expect(createCallResult({ content: [] }).text()).toBeNull();
  });

  it.each([
    { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
    { type: 'resource_link', uri: 'fixture://file', name: 'file' },
  ])('retains the raw fallback for $type alongside empty text', (block) => {
    const result = createCallResult({ content: [{ type: 'text', text: '' }, block] });
    expect(result.text()).toBeNull();
    expect(result.content()).toContain(block);
  });

  it('keeps structured text when the content contains only a placeholder', () => {
    const result = createCallResult({ content: [{ type: 'text', text: '' }], structuredContent: { text: 'kept' } });
    expect(result.text()).toBe('kept');
  });

  it('treats a modern complete result like the legacy result shape', () => {
    const result = createCallResult({
      resultType: 'complete',
      content: [{ type: 'text', text: 'modern result' }],
    });
    expect(result.text()).toBe('modern result');
  });

  it('extracts text from content array nested inside raw wrapper', () => {
    const response = {
      raw: {
        content: [
          {
            type: 'text',
            text: 'Available pages for stanfordnlp/dspy:\n\n- 1 Overview',
          },
        ],
      },
    };
    const result = createCallResult(response);
    expect(result.text()).toBe('Available pages for stanfordnlp/dspy:\n\n- 1 Overview');
  });

  it('extracts multiple text entries and joins them', () => {
    const response = {
      content: [
        {
          type: 'text',
          text: 'First part',
        },
        {
          type: 'text',
          text: 'Second part',
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.text()).toBe('First part\nSecond part');
  });

  it('returns null when no text content is available', () => {
    const response = {
      content: [
        {
          type: 'image',
          data: 'base64...',
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.text()).toBe(null);
  });

  it('returns string when raw is already a string', () => {
    const response = 'Simple string response';
    const result = createCallResult(response);
    expect(result.text()).toBe('Simple string response');
  });
});

describe('createCallResult image extraction', () => {
  it('extracts image blocks from content', () => {
    const response = {
      content: [
        { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
        { type: 'image', mimeType: 'image/jpeg', data: 'd29ybGQ=' },
      ],
    };
    const result = createCallResult(response);
    expect(result.images()).toEqual([
      { mimeType: 'image/png', data: 'aGVsbG8=' },
      { mimeType: 'image/jpeg', data: 'd29ybGQ=' },
    ]);
  });

  it('extracts image blocks nested under raw.content', () => {
    const response = {
      raw: {
        content: [{ type: 'image', data: 'aGVsbG8=' }],
      },
    };
    const result = createCallResult(response);
    expect(result.images()).toEqual([{ mimeType: 'image/png', data: 'aGVsbG8=' }]);
  });

  it('returns null when no images exist', () => {
    const response = {
      content: [{ type: 'text', text: 'no image here' }],
    };
    const result = createCallResult(response);
    expect(result.images()).toBeNull();
  });
});

describe('createCallResult markdown extraction', () => {
  it('extracts markdown from content array', () => {
    const response = {
      content: [
        {
          type: 'markdown',
          text: '# Header\n\nContent',
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.markdown()).toBe('# Header\n\nContent');
  });

  it('extracts markdown from content array nested inside raw wrapper', () => {
    const response = {
      raw: {
        content: [
          {
            type: 'markdown',
            text: '## Subtitle',
          },
        ],
      },
    };
    const result = createCallResult(response);
    expect(result.markdown()).toBe('## Subtitle');
  });

  it('extracts markdown from structuredContent nested inside raw wrapper', () => {
    const response = {
      raw: {
        structuredContent: {
          markdown: '_italic_',
        },
      },
    };
    const result = createCallResult(response);
    expect(result.markdown()).toBe('_italic_');
  });
});

describe('createCallResult json extraction', () => {
  it('returns null for text-only content', () => {
    const response = {
      content: [
        {
          type: 'text',
          text: 'Plain text',
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.json()).toBe(null);
  });

  it('extracts json from content array with json type', () => {
    const response = {
      content: [
        {
          type: 'json',
          json: { foo: 'bar' },
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.json()).toEqual({ foo: 'bar' });
  });

  it('returns all items when content array has multiple json entries', () => {
    const response = {
      content: [
        { type: 'json', json: { id: 1, name: 'first' } },
        { type: 'json', json: { id: 2, name: 'second' } },
        { type: 'json', json: { id: 3, name: 'third' } },
      ],
    };
    const result = createCallResult(response);
    expect(result.json()).toEqual([
      { id: 1, name: 'first' },
      { id: 2, name: 'second' },
      { id: 3, name: 'third' },
    ]);
  });

  it('retains JSON null alongside other parsed payloads', () => {
    expect(
      createCallResult({
        content: [
          { type: 'text', text: 'null' },
          { type: 'text', text: '{"id":1}' },
          { type: 'text', text: 'false' },
        ],
      }).json()
    ).toEqual([null, { id: 1 }, false]);
    expect(
      createCallResult({
        content: [
          { type: 'json', json: null },
          { type: 'json', json: { id: 1 } },
        ],
      }).json()
    ).toEqual([null, { id: 1 }]);
  });

  it('keeps an explicit structured JSON null ahead of parsed fallback text', () => {
    expect(
      createCallResult({
        structuredContent: { json: null },
        content: [{ type: 'text', text: '{"fallback":true}' }],
      }).json()
    ).toBeNull();
  });

  it('returns all items when content has mixed json and text-parseable-as-json entries', () => {
    const response = {
      content: [
        { type: 'json', json: { source: 'json-type' } },
        { type: 'text', text: '{"source":"text-type"}' },
      ],
    };
    const result = createCallResult(response);
    expect(result.json()).toEqual([{ source: 'json-type' }, { source: 'text-type' }]);
  });

  it('extracts json from structuredContent nested inside raw wrapper', () => {
    const response = {
      raw: {
        structuredContent: {
          json: { nested: true },
        },
      },
    };
    const result = createCallResult(response);
    expect(result.json()).toEqual({ nested: true });
  });

  it('prefers structuredContent nested inside a result wrapper over parsed text content', () => {
    const response = {
      result: {
        content: [
          {
            type: 'text',
            text: '{\n  "entities": [],\n  "relations": []\n}',
          },
        ],
        structuredContent: {
          entities: [],
          relations: [],
        },
      },
    };
    const result = createCallResult(response);
    expect(result.text()).toBe('{\n  "entities": [],\n  "relations": []\n}');
    expect(result.json()).toEqual({
      entities: [],
      relations: [],
    });
  });

  it('returns plain structuredContent objects even when they are not wrapped', () => {
    const response = {
      structuredContent: {
        status: 'ok',
        summary: 'No envelope keys here',
      },
    };
    const result = createCallResult(response);
    expect(result.json()).toEqual({
      status: 'ok',
      summary: 'No envelope keys here',
    });
  });

  it('returns the full structuredContent object when data is only one field among many', () => {
    const response = {
      raw: {
        structuredContent: {
          error: {
            type: 'USER_ERROR',
            message: 'Base name is required and cannot be empty or only whitespace',
            retryable: false,
            code: 'INVALID_NAME',
          },
          status: 'error',
          summary: 'Failed to create base: name is required',
          data: {},
          meta: {},
          trace_id: 'trace-123',
        },
      },
    };
    const result = createCallResult(response);
    expect(result.json()).toEqual({
      error: {
        type: 'USER_ERROR',
        message: 'Base name is required and cannot be empty or only whitespace',
        retryable: false,
        code: 'INVALID_NAME',
      },
      status: 'error',
      summary: 'Failed to create base: name is required',
      data: {},
      meta: {},
      trace_id: 'trace-123',
    });
  });

  it('returns the full parsed json object when text content includes data plus error fields', () => {
    const response = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: {
              type: 'USER_ERROR',
              message: 'Base name is required and cannot be empty or only whitespace',
              retryable: false,
              code: 'INVALID_NAME',
            },
            status: 'error',
            summary: 'Failed to create base: name is required',
            data: {},
            meta: {},
            trace_id: 'trace-123',
          }),
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.json()).toEqual({
      error: {
        type: 'USER_ERROR',
        message: 'Base name is required and cannot be empty or only whitespace',
        retryable: false,
        code: 'INVALID_NAME',
      },
      status: 'error',
      summary: 'Failed to create base: name is required',
      data: {},
      meta: {},
      trace_id: 'trace-123',
    });
  });
});

describe('createCallResult resource extraction', () => {
  it('extracts text from resource content blocks', () => {
    const response = {
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///repo/README.md',
            mimeType: 'text/markdown',
            text: '# My Project\n\nA description.',
          },
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.text()).toBe('# My Project\n\nA description.');
  });

  it('treats markdown resources as markdown output too', () => {
    const response = {
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///repo/README.md',
            mimeType: 'text/markdown',
            text: '# My Project\n\nA description.',
          },
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.markdown()).toBe('# My Project\n\nA description.');
  });

  it('creates placeholder for binary resource content blocks', () => {
    const response = {
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///repo/logo.png',
            mimeType: 'image/png',
            blob: 'aGVsbG8=',
          },
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.text()).toBe('[Binary resource: file:///repo/logo.png]');
  });

  it('extracts text from mixed content blocks including resources', () => {
    const response = {
      content: [
        { type: 'text', text: 'Here is the file:' },
        {
          type: 'resource',
          resource: {
            uri: 'file:///repo/src/index.ts',
            mimeType: 'text/typescript',
            text: 'console.log("hello");',
          },
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.text()).toBe('Here is the file:\nconsole.log("hello");');
  });

  it('parses JSON from resource text content', () => {
    const response = {
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///repo/config.json',
            mimeType: 'application/json',
            text: '{"key":"value"}',
          },
        },
      ],
    };
    const result = createCallResult(response);
    expect(result.json()).toEqual({ key: 'value' });
  });
});

describe('createCallResult structured accessors', () => {
  it('reads nested payloads without treating result helper methods as JSON data', () => {
    for (const payload of [{ content: [{ type: 'text', text: '{"ok":true}' }] }, { structuredContent: { ok: true } }]) {
      expect(createCallResult(createCallResult(payload)).json()).toEqual({ ok: true });
    }
  });

  it('stops envelope traversal at the documented wrapper depth', () => {
    const tooDeep = [{ type: 'text', text: 'hidden' }];
    const result = createCallResult({ raw: { result: { raw: { content: tooDeep } } } });
    expect(result.content()).toBeNull();
    expect(result.text()).toBeNull();
  });

  it('collects bare JSON strings while ignoring malformed and unknown content entries', () => {
    const result = createCallResult({
      content: [
        '{"ok":true}',
        'not-json',
        null,
        { value: 'missing type' },
        { type: 'audio', data: 'ignored' },
        { type: 'text', text: 42 },
        { type: 'resource' },
      ],
    });
    expect(result.json()).toEqual({ ok: true });
    expect(result.text()).toBeNull();
  });

  it('parses raw JSON strings and preserves typed structured primitives', () => {
    expect(createCallResult('{"raw":true}').json()).toEqual({ raw: true });
    expect(createCallResult({ structuredContent: '{"structured":true}' }).json()).toEqual({ structured: true });
    expect(createCallResult({ structuredContent: '["730027840032501799"]' }).json()).toEqual(['730027840032501799']);
    expect(createCallResult({ structuredContent: 42 }).json()).toBe(42);
  });

  it('content() returns nested raw content array', () => {
    const nested = [{ type: 'text', text: 'Hello' }];
    const response = {
      raw: {
        content: nested,
      },
    };
    const result = createCallResult(response);
    expect(result.content()).toBe(nested);
  });

  it('structuredContent() returns nested raw structuredContent', () => {
    const structured = { text: 'Inner text' };
    const response = {
      raw: {
        structuredContent: structured,
      },
    };
    const result = createCallResult(response);
    expect(result.structuredContent()).toBe(structured);
  });

  it('text() falls back to structuredContent.text when no content exists', () => {
    const response = {
      raw: {
        structuredContent: {
          text: 'Structured fallback',
        },
      },
    };
    const result = createCallResult(response);
    expect(result.text()).toBe('Structured fallback');
  });
});

describe('result collection', () => {
  it('reads a resource getter once and still collects ordinary content', () => {
    let reads = 0;
    const result = createCallResult({
      get contents() {
        return ++reads === 1 ? [] : undefined;
      },
      content: [{ type: 'text', text: 'kept' }],
    });
    expect(result.text()).toBe('kept');
    expect(result.images()).toBeNull();
    expect(reads).toBe(1);
  });

  it('takes content and structured data independently in raw-before-result order', () => {
    const content = [{ type: 'text', text: 'first' }];
    const structuredContent = { json: { from: 'result' } };
    const result = createCallResult({
      raw: { raw: { content } },
      result: { content: [{ type: 'text', text: 'second' }], structuredContent },
    });
    expect(result.content()).toBe(content);
    expect(result.text()).toBe('first');
    expect(result.structuredContent()).toBe(structuredContent);
    expect(result.json()).toEqual({ from: 'result' });
  });

  it('keeps resource and tool blocks ordered across repeated reads', () => {
    const result = createCallResult({
      contents: [{ text: '{"from":"resource"}', mimeType: 'text/markdown' }],
      content: [
        { type: 'text', text: 'null' },
        { type: 'resource', resource: { text: '{"from":"embedded"}' } },
        { type: 'markdown', text: 'plain' },
      ],
    });
    expect(result.markdown(' / ')).toBe('{"from":"resource"} / plain');
    expect(result.json()).toEqual([{ from: 'resource' }, null, { from: 'embedded' }]);
    expect(result.text('|')).toBe('{"from":"resource"}|null|{"from":"embedded"}|plain');
  });

  it('waits for JSON access before rejecting precision loss in a resource', () => {
    const text = '{"id":730027840032501799}';
    const result = createCallResult({ contents: [{ text }] });
    expect(result.text()).toBe(text);
    expect(() => result.json()).toThrow('Unsupported numeric precision');
    expect(result.text()).toBe(text);
  });
});
