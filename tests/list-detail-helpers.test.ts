import { describe, expect, it } from 'vitest';
import { parseCallArguments } from '../src/cli/call-arguments.js';
import type { GeneratedOption } from '../src/cli/generate/tools.js';
import { extractOptions } from '../src/cli/generate/tools.js';
import { buildTerminalToolDoc, buildToolDoc, selectDisplayOptions } from '../src/cli/list-detail-helpers.js';
import { buildDocComment, wrapCommentText } from '../src/cli/list-doc-comments.js';
import {
  formatCallExpressionExample,
  formatFlagUsage,
  formatFunctionSignature,
  formatOptionalSummary,
} from '../src/cli/list-signature.js';

const baseOption = (overrides: Partial<GeneratedOption> = {}): GeneratedOption => ({
  property: 'field',
  cliName: 'field',
  description: 'desc',
  required: true,
  type: 'string',
  placeholder: '<field>',
  ...overrides,
});

describe('wrapCommentText', () => {
  it('wraps long sentences across multiple lines', () => {
    const text = 'This is a very long sentence designed to exceed the width limit and therefore wrap neatly.';
    const lines = wrapCommentText(text, 40);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join(' ')).toBe(text.trim());
    expect(lines.every((line) => line.length <= 40)).toBe(true);
  });
});

describe('selectDisplayOptions', () => {
  it('keeps the first optional parameters in order while reserving room for late required ones', () => {
    const options = Array.from({ length: 7 }, (_, index) =>
      baseOption({ property: String(index), required: index === 4 || index === 6 })
    );
    const { displayOptions, hiddenOptions } = selectDisplayOptions(options, true);
    expect(displayOptions.map((option) => option.property)).toEqual(['0', '1', '2', '4', '6']);
    expect(hiddenOptions.map((option) => option.property)).toEqual(['3', '5']);
  });

  it('always shows at least five parameters even when optional', () => {
    const options = Array.from({ length: 6 }, (_, index) => baseOption({ property: `opt${index}`, required: false }));
    const { displayOptions, hiddenOptions } = selectDisplayOptions(options, true);
    expect(displayOptions).toHaveLength(5);
    expect(hiddenOptions).toHaveLength(1);
  });
});

describe('buildDocComment', () => {
  it('inserts a blank line between description and parameter docs and wraps content', () => {
    const options = [
      baseOption({
        property: 'teamId',
        description:
          'The team ID to get the deployment events for. Alternatively the team slug can be used. Team IDs start with "team_". If you do not know the team ID or slug, it can be found through these mechanism: Read the file .vercel/project.json, Use the list_teams tool',
      }),
    ];
    const lines = buildDocComment('List Vercel projects with lots of details.', options);
    expect(lines).toBeDefined();
    const printable = (lines ?? []).map(stripAnsi);
    const separatorIndex = printable.findIndex((line) => line.trim() === '*');
    expect(separatorIndex).toBeGreaterThan(0);
    const paramLine = printable.find((line) => line.includes('@param teamId'));
    expect(paramLine).toBeDefined();
    const continuationLine = printable.find((line) => line.includes('Team IDs start with'));
    expect(continuationLine).toBeDefined();
  });
});

describe('formatOptionalSummary', () => {
  it('shows at most five names and appends ellipsis for the rest', () => {
    const hidden = Array.from({ length: 7 }, (_, index) => baseOption({ property: `param${index}` }));
    const summary = stripAnsi(formatOptionalSummary(hidden));
    expect(summary).toContain('optional (7)');
    expect(summary).toContain('param0');
    expect(summary.trim().endsWith('...')).toBe(true);
  });
});

describe('formatFlagUsage', () => {
  it('renders required, optional, and extra flags consistently', () => {
    const options = [
      baseOption({ property: 'title', cliName: 'title', required: true, placeholder: '<title>' }),
      baseOption({ property: 'body', cliName: 'body', required: false, placeholder: '<body>' }),
    ];
    const usage = formatFlagUsage(options, [{ text: '--raw <json>' }], { colorize: false });
    expect(usage).toBe('--title <title> [--body <body>] [--raw <json>]');
  });
});

describe('formatFunctionSignature', () => {
  it('renders uncolored TypeScript-style signatures when colorize is false', () => {
    const signature = formatFunctionSignature(
      'create_comment',
      [
        baseOption({ property: 'issueId', description: 'Issue identifier', required: true }),
        baseOption({ property: 'parentId', required: false, description: 'Optional parent' }),
      ],
      { title: 'Comment' },
      { colorize: false }
    );
    expect(signature).toBe('function create_comment(issueId: string, parentId?: string): Comment;');
  });

  it('renders array parameters from their schema item types', () => {
    const signature = formatFunctionSignature(
      'filter_docs',
      [
        baseOption({ property: 'names', type: 'array', arrayItemType: 'string' }),
        baseOption({ property: 'scores', type: 'array', arrayItemType: 'number' }),
        baseOption({ property: 'enabled', type: 'array', arrayItemType: 'boolean' }),
        baseOption({ property: 'metadata', type: 'array', arrayItemType: 'object' }),
        baseOption({ property: 'unknownItems', type: 'array', arrayItemType: 'unknown' }),
        baseOption({ property: 'missingItems', type: 'array' }),
      ],
      undefined,
      { colorize: false }
    );

    expect(signature).toBe(
      'function filter_docs(names: string[], scores: number[], enabled: boolean[], metadata: Record<string, unknown>[], unknownItems: unknown[], missingItems: unknown[]);'
    );
  });

  it('keeps the array shape when enum members come from array items', () => {
    const signature = formatFunctionSignature(
      'search_docs',
      [
        baseOption({ property: 'sources', type: 'array', arrayItemType: 'string', enumValues: ['web', 'news'] }),
        baseOption({ property: 'tags', type: 'array', arrayItemType: 'string', enumValues: ['stable'] }),
        baseOption({ property: 'mode', type: 'string', enumValues: ['fast', 'deep'] }),
      ],
      undefined,
      { colorize: false }
    );

    expect(signature).toBe(
      'function search_docs(sources: ("web" | "news")[], tags: "stable"[], mode: "fast" | "deep");'
    );
  });

  it('agrees with the call example it renders for the same schema', () => {
    const options = extractOptions({
      name: 'search_docs',
      inputSchema: {
        type: 'object',
        properties: {
          sources: { type: 'array', items: { type: 'string', enum: ['web', 'news'] } },
        },
        required: ['sources'],
      },
    });
    const signature = formatFunctionSignature('search_docs', options, undefined, { colorize: false });
    const example = formatCallExpressionExample('docs', 'search_docs', options);

    expect(signature).toBe('function search_docs(sources: ("web" | "news")[]);');
    expect(example).toBe(`mcporter call 'docs.search_docs(sources: ["web"])'`);
  });

  it('normalizes integer item output schemas to number arrays', () => {
    const signature = formatFunctionSignature(
      'list_ids',
      [],
      { type: 'array', items: { type: 'integer' } },
      { colorize: false }
    );
    expect(signature).toBe('function list_ids(): number[];');
  });

  it('falls back to unknown return types when schema is empty', () => {
    const signature = stripAnsi(formatFunctionSignature('list_docs', [], undefined));
    expect(signature).toBe('function list_docs();');
  });
});

describe('formatCallExpressionExample', () => {
  it.each(['page-size', 'filter.name', 'first name', '0', 'unit$', 'a"b'])(
    'round-trips the schema property %s through the call parser',
    (property) => {
      const options = extractOptions({
        name: 'search',
        inputSchema: {
          type: 'object',
          properties: { [property]: { type: 'integer', default: 25 } },
          required: [property],
        },
      });
      const example = formatCallExpressionExample('docs', 'search', options);
      const expression = example.slice("mcporter call '".length, -1);
      expect(parseCallArguments([expression]).args).toEqual({ [property]: 25 });
    }
  );

  it.each(['123', 'true', 'false'])('keeps string default %s typed as a string in runnable examples', (value) => {
    const options = extractOptions({
      name: 'search',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', default: value } },
        required: ['query'],
      },
    });
    const example = formatCallExpressionExample('docs', 'search', options);
    expect(example).toBeDefined();
    const expression = example.slice("mcporter call '".length, -1);
    expect(parseCallArguments([expression]).args).toEqual({ query: value });
  });

  it('uses example literals when provided and falls back for ids', () => {
    const example = formatCallExpressionExample('linear', 'create_issue', [
      baseOption({ property: 'title', required: true, exampleValue: 'Bug' }),
      baseOption({ property: 'teamId', required: true }),
      baseOption({ property: 'parentId', required: false }),
    ]);
    expect(example).toBe(`mcporter call 'linear.create_issue(title: "Bug", teamId: "example-id")'`);
  });

  it('quotes URL selectors', () => {
    const example = formatCallExpressionExample(
      'adhoc-sentry',
      'use_sentry',
      [baseOption({ property: 'request', required: true })],
      { callSelector: 'https://mcp.sentry.dev/mcp?agent=1' }
    );
    expect(example).toBe('mcporter call \'https://mcp.sentry.dev/mcp?agent=1.use_sentry(request: "value")\'');
  });

  it('keeps array examples consistent with their item types', () => {
    const example = formatCallExpressionExample('fixture', 'array_probe', [
      baseOption({ property: 'scores', type: 'array', arrayItemType: 'number', exampleValue: '1,2' }),
      baseOption({ property: 'flags', type: 'array', arrayItemType: 'boolean', exampleValue: 'true,false' }),
      baseOption({
        property: 'records',
        type: 'array',
        arrayItemType: 'object',
        exampleValue: '[{"key":"value"}]',
      }),
      baseOption({ property: 'names', type: 'array', arrayItemType: 'string', exampleValue: 'value1,value2' }),
    ]);

    expect(example).toBe(
      `mcporter call 'fixture.array_probe(scores: [1, 2], flags: [true, false], records: [{"key":"value"}], names: ["value1", "value2"])'`
    );
  });

  it('keeps empty argument lists for long selectors', () => {
    expect(formatCallExpressionExample('library', 'read', [], { maxLength: 10 })).toBe(
      "mcporter call 'library.read()'"
    );
  });

  it('quotes the complete call after shortening at an argument boundary', () => {
    const example = formatCallExpressionExample(
      'docs',
      'search',
      [
        baseOption({ property: 'author', exampleValue: "O'Brien" }),
        baseOption({ property: 'title', exampleValue: 'A long title for the book' }),
      ],
      { maxLength: 62 }
    );
    expect(example).toBe(String.raw`mcporter call 'docs.search(author: "O'\''Brien", ...)'`);
  });
});

describe('buildToolDoc', () => {
  it.each([
    ['unit$', '123456789012345678901234567890123'],
    ['unit$', '1234567890123456789012345678901234'],
    ['page-size', '123456789012345678901234567'],
  ])('keeps a mixed %s example runnable at the default display limit with query %s', (property, query) => {
    const doc = buildTerminalToolDoc({
      serverName: 'docs',
      toolName: 'find',
      options: extractOptions({
        name: 'find',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string', default: query }, [property]: { type: 'integer', default: 25 } },
          required: ['query', property],
        },
      }),
      requiredOnly: true,
      colorize: false,
    });
    const example = doc.examples[0] ?? '';
    expect(example.length).toBeLessThanOrEqual(80);
    expect(example).not.toContain('...');
    expect(parseCallArguments([example.slice("mcporter call '".length, -1)]).args).toEqual({ query, [property]: 25 });
  });

  it('preserves whitespace in the value of a quoted choice', () => {
    const value = 'first\tsecond\u0085third\u200e';
    const doc = buildTerminalToolDoc({
      serverName: 'docs',
      toolName: 'search',
      options: extractOptions({
        name: 'search',
        inputSchema: { type: 'object', properties: { field: { type: 'string', enum: [value, 'first second third'] } } },
      }),
      requiredOnly: true,
      colorize: false,
    });
    const choice = String.raw`"first\tsecond\u0085third\u200e"`;
    expect(doc.flagUsage).toContain(`${choice}|first second third`);
    expect(doc.optionDocs[0]?.description).toContain(`choices: ${choice}, first second third`);
    const expression = doc.examples[0]?.slice("mcporter call '".length, -1) ?? '';
    expect(expression).not.toContain('\u0085');
    expect(parseCallArguments([expression]).args).toEqual({ field: value });
  });

  it('produces reusable doc blocks and summaries', () => {
    const options = [
      baseOption({
        property: 'issueId',
        cliName: 'issue-id',
        placeholder: '<issue-id>',
        description: 'Issue identifier',
        required: true,
      }),
      baseOption({
        property: 'body',
        cliName: 'body',
        placeholder: '<body>',
        description: 'Markdown body',
        required: true,
      }),
      baseOption({
        property: 'parentId',
        cliName: 'parent-id',
        placeholder: '<parent-id>',
        description: 'Optional parent',
        required: false,
      }),
    ];
    const doc = buildToolDoc({
      serverName: 'linear',
      toolName: 'create_comment',
      description: 'Create a comment',
      outputSchema: { title: 'Comment' },
      options,
      requiredOnly: true,
      colorize: false,
    });
    expect(doc.signature).toBe('function create_comment(issueId: string, body: string, parentId?: string): Comment;');
    expect(doc.tsSignature).toBe('function create_comment(issueId: string, body: string, parentId?: string): Comment;');
    expect(stripAnsi(doc.flagUsage)).toBe('--issue-id <issue-id> --body <body> [--parent-id <parent-id>]');
    expect(doc.optionalSummary).toBeUndefined();
    expect(doc.examples[0]).toContain("mcporter call 'linear.create_comment");
    expect(doc.optionDocs.map((entry) => entry.flagLabel)).toEqual([
      '--issue-id <issue-id>',
      '--body <body>',
      '--parent-id <parent-id>',
    ]);
    expect(doc.optionDocs[0]?.description).toContain('Issue identifier');
    expect(doc.hiddenOptions).toHaveLength(0);
  });
});

function stripAnsi(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '\u001B') {
      index += 1;
      while (index < value.length && value[index] !== 'm') {
        index += 1;
      }
      continue;
    }
    result += char;
  }
  return result;
}
