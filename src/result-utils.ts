import { analyzeConnectionError, type ConnectionIssue } from './error-classifier.js';
import { normalizeSupportedJson, parseJsonWithPrecision, UnsupportedNumericPrecisionError } from './json-precision.js';

export interface ImageContent {
  data: string;
  mimeType: string;
}

export interface CallResult<T = unknown> {
  raw: T;
  text(joiner?: string): string | null;
  markdown(joiner?: string): string | null;
  json<J = unknown>(): J | null;
  images(): ImageContent[] | null;
  content(): unknown[] | null;
  structuredContent(): unknown;
}

interface ExtractedEnvelope {
  content: unknown[] | null;
  structuredContent: unknown;
}

interface CollectedCallContent {
  content: unknown[] | null;
  structuredContent: unknown;
  textEntries: string[];
  markdownEntries: string[];
  jsonCandidates: Array<() => unknown>;
  images: ImageContent[];
}

function extractEnvelope(raw: unknown): ExtractedEnvelope {
  return collectEnvelopeFields(raw, { content: null, structuredContent: null }, 0);
}

function collectEnvelopeFields(raw: unknown, envelope: ExtractedEnvelope, depth: number): ExtractedEnvelope {
  if (!raw || typeof raw !== 'object') {
    return envelope;
  }

  const obj = raw as Record<string, unknown>;
  let { content, structuredContent } = envelope;

  if (!content && 'content' in obj && Array.isArray(obj.content)) {
    content = obj.content as unknown[];
  }
  if (structuredContent === null && 'structuredContent' in obj && typeof obj.structuredContent !== 'function') {
    structuredContent = obj.structuredContent;
  }

  const updated = { content, structuredContent };
  if (depth >= 2) {
    return updated;
  }

  let nested = updated;
  if ('raw' in obj) {
    nested = collectEnvelopeFields(obj.raw, nested, depth + 1);
  }
  if ('result' in obj) {
    nested = collectEnvelopeFields(obj.result, nested, depth + 1);
  }
  return nested;
}

// asString converts known content/value shapes into plain strings.
function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (value && typeof value === 'object' && 'text' in value) {
    const text = (value as Record<string, unknown>).text;
    return typeof text === 'string' ? text : null;
  }
  return null;
}

function collectCallContent(raw: unknown): CollectedCallContent {
  const envelope = extractEnvelope(raw);
  const textEntries: string[] = [];
  const markdownEntries: string[] = [];
  const jsonCandidates: Array<() => unknown> = [];
  const images: ImageContent[] = [];
  const rawContents =
    raw && typeof raw === 'object' && Array.isArray((raw as { contents?: unknown }).contents)
      ? ((raw as { contents: unknown[] }).contents ?? [])
      : undefined;
  if (rawContents) {
    for (const resource of rawContents) {
      collectResourcePayload(resource, textEntries, markdownEntries, jsonCandidates);
    }
  }

  for (const entry of envelope.content ?? []) {
    if (typeof entry === 'string') {
      jsonCandidates.push(() => tryParseJson(entry));
      continue;
    }
    if (!entry || typeof entry !== 'object' || !('type' in entry)) {
      continue;
    }

    const typedEntry = entry as Record<string, unknown>;
    if (typedEntry.type === 'json') {
      jsonCandidates.push(() => tryParseJson(entry));
      continue;
    }
    if (typedEntry.type === 'image') {
      const data = typedEntry.data;
      const mimeType = typedEntry.mimeType ?? 'image/png';
      if (typeof data === 'string' && typeof mimeType === 'string') {
        images.push({ data, mimeType });
      }
      continue;
    }
    if (typedEntry.type === 'resource') {
      const resource = typedEntry.resource as Record<string, unknown> | undefined;
      collectResourcePayload(resource, textEntries, markdownEntries, jsonCandidates);
      continue;
    }
    if (typedEntry.type !== 'text' && typedEntry.type !== 'markdown') {
      continue;
    }

    const text = asString(entry);
    if (text === null) {
      continue;
    }
    textEntries.push(text);
    if (typedEntry.type === 'markdown') {
      markdownEntries.push(text);
    }
    jsonCandidates.push(() => tryParseJson(text));
  }

  const blockCount = (envelope.content?.length ?? 0) + (rawContents?.length ?? 0);
  const hasOtherPayload = blockCount > textEntries.length || envelope.structuredContent != null;
  if (hasOtherPayload && textEntries.every((text) => text === '')) {
    textEntries.length = 0;
    markdownEntries.length = 0;
  }

  return {
    content: envelope.content,
    structuredContent: envelope.structuredContent,
    textEntries,
    markdownEntries,
    jsonCandidates,
    images,
  };
}

function collectResourcePayload(
  resource: unknown,
  textEntries: string[],
  markdownEntries: string[],
  jsonCandidates: Array<() => unknown>
): void {
  if (!resource || typeof resource !== 'object') {
    return;
  }
  const record = resource as Record<string, unknown>;
  const uri = typeof record.uri === 'string' ? record.uri : '';
  const mimeType = typeof record.mimeType === 'string' ? record.mimeType : '';
  if (typeof record.text === 'string') {
    textEntries.push(record.text);
    if (mimeType.toLowerCase().includes('markdown')) {
      markdownEntries.push(record.text);
    }
    const text = record.text;
    jsonCandidates.push(() => tryParseJson(text));
  } else if (typeof record.blob === 'string') {
    textEntries.push(`[Binary resource: ${uri}]`);
  }
}

function collectText(entries: string[], joiner: string): string | null {
  if (entries.length === 0) {
    return null;
  }
  return entries.join(joiner);
}

function collectImages(images: ImageContent[]): ImageContent[] | null {
  if (images.length === 0) {
    return null;
  }
  return images;
}

function unwrapJsonEnvelope(record: Record<string, unknown>, fallback: unknown): unknown {
  if ('json' in record) {
    return record.json;
  }
  if ('data' in record) {
    return Object.keys(record).length === 1 ? record.data : fallback;
  }
  return undefined;
}

function parseStructuredContent(value: unknown): unknown {
  if (value === undefined || value === null || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  value = normalizeSupportedJson(value);
  if (typeof value === 'string' && /^[[{]/.test(value.trim())) {
    return tryParseJson(value) ?? value;
  }
  if (typeof value !== 'object') {
    return value;
  }

  const unwrapped = unwrapJsonEnvelope(value as Record<string, unknown>, value);
  return unwrapped === undefined ? value : unwrapped;
}

// An undefined result means no JSON was recovered; null is valid JSON data.
function tryParseJson(value: unknown): unknown {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'object') {
    const unwrapped = unwrapJsonEnvelope(value as Record<string, unknown>, value);
    if (unwrapped !== undefined) {
      return normalizeSupportedJson(unwrapped);
    }
  }
  if (typeof value === 'string') {
    try {
      return parseJsonWithPrecision(value);
    } catch (error) {
      if (error instanceof UnsupportedNumericPrecisionError) throw error;
      return undefined;
    }
  }
  return undefined;
}

// createCallResult wraps a tool response with helpers for common content types.
export function createCallResult<T = unknown>(raw: T): CallResult<T> {
  let cachedContent: CollectedCallContent | undefined;
  const getCollectedContent = (): CollectedCallContent => {
    if (cachedContent) {
      return cachedContent;
    }
    cachedContent = collectCallContent(raw);
    return cachedContent;
  };

  return {
    raw,
    text(joiner = '\n') {
      if (raw == null) {
        return null;
      }
      if (typeof raw === 'string') {
        return raw;
      }

      const collected = getCollectedContent();
      const combinedText = collectText(collected.textEntries, joiner);
      if (combinedText !== null) {
        return combinedText;
      }
      return asString(collected.structuredContent);
    },
    markdown(joiner = '\n') {
      const collected = getCollectedContent();
      const structured = collected.structuredContent;
      if (structured && typeof structured === 'object') {
        const markdown = (structured as Record<string, unknown>).markdown;
        if (typeof markdown === 'string') {
          return markdown;
        }
      }
      return collectText(collected.markdownEntries, joiner);
    },
    json<J = unknown>() {
      const collected = getCollectedContent();
      const parsedStructured = parseStructuredContent(collected.structuredContent);
      if (parsedStructured !== undefined) {
        return parsedStructured as J;
      }
      const jsonCandidates = collected.jsonCandidates
        .map((candidate) => candidate())
        .filter((value) => value !== undefined);
      if (jsonCandidates.length === 1) {
        return jsonCandidates[0] as J;
      }
      if (jsonCandidates.length > 1) {
        return jsonCandidates as J;
      }
      if (typeof raw === 'string') {
        const parsedRaw = tryParseJson(raw);
        if (parsedRaw !== undefined) {
          return parsedRaw as J;
        }
      }
      const textContent = this.text?.();
      if (typeof textContent === 'string') {
        const parsedText = tryParseJson(textContent);
        if (parsedText !== undefined) {
          return parsedText as J;
        }
      }
      const markdownContent = this.markdown?.();
      if (typeof markdownContent === 'string') {
        const parsedMarkdown = tryParseJson(markdownContent);
        if (parsedMarkdown !== undefined) {
          return parsedMarkdown as J;
        }
      }
      return null;
    },
    images() {
      const collected = getCollectedContent();
      return collectImages(collected.images);
    },
    content() {
      return getCollectedContent().content;
    },
    structuredContent() {
      return getCollectedContent().structuredContent;
    },
  };
}

export type { ConnectionIssue } from './error-classifier.js';

export function describeConnectionIssue(error: unknown): ConnectionIssue {
  return analyzeConnectionError(error);
}

export function wrapCallResult<T = unknown>(raw: T): { raw: T; callResult: CallResult<T> } {
  return { raw, callResult: createCallResult(raw) };
}
