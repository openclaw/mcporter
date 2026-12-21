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

interface CollectedCallContent extends ExtractedEnvelope {
  textEntries: string[];
  markdownEntries: string[];
  jsonCandidates: unknown[];
  images: ImageContent[];
}

function collectEnvelopeFields(value: unknown, envelope: ExtractedEnvelope, depth = 0): void {
  if (!value || typeof value !== 'object') return;
  if (!envelope.content && 'content' in value && Array.isArray(value.content)) {
    envelope.content = value.content;
  }
  if (
    envelope.structuredContent === null &&
    'structuredContent' in value &&
    typeof value.structuredContent !== 'function'
  ) {
    envelope.structuredContent = value.structuredContent;
  }
  // Only unwrap two levels, visiting raw before result for each field.
  if (depth >= 2) return;
  if ('raw' in value) collectEnvelopeFields(value.raw, envelope, depth + 1);
  if ('result' in value) collectEnvelopeFields(value.result, envelope, depth + 1);
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || !('text' in value)) return null;
  const text = value.text;
  return typeof text === 'string' ? text : null;
}

function collectCallContent(raw: unknown): CollectedCallContent {
  const envelope: ExtractedEnvelope = { content: null, structuredContent: null };
  collectEnvelopeFields(raw, envelope);
  const textEntries: string[] = [];
  const markdownEntries: string[] = [];
  // Defer parsing until json() is requested. Text access must not reject large numeric literals.
  const jsonCandidates: unknown[] = [];
  const images: ImageContent[] = [];

  function addText(text: string, markdown: boolean) {
    textEntries.push(text);
    if (markdown) markdownEntries.push(text);
    jsonCandidates.push(text);
  }

  function addResource(value: unknown) {
    if (!value || typeof value !== 'object') return;
    const resource = value as Record<string, unknown>;
    if (typeof resource.text === 'string') {
      addText(
        resource.text,
        typeof resource.mimeType === 'string' && resource.mimeType.toLowerCase().includes('markdown')
      );
    } else if (typeof resource.blob === 'string') {
      const uri = typeof resource.uri === 'string' ? resource.uri : '';
      textEntries.push(`[Binary resource: ${uri}]`);
    }
  }

  const contents = raw && typeof raw === 'object' ? (raw as { contents?: unknown }).contents : undefined;
  const resources = Array.isArray(contents) ? contents : [];
  for (const resource of resources) addResource(resource);
  for (const entry of envelope.content ?? []) {
    if (typeof entry === 'string') {
      jsonCandidates.push(entry);
      continue;
    }
    if (!entry || typeof entry !== 'object' || !('type' in entry)) continue;
    const block = entry as Record<string, unknown>;
    switch (block.type) {
      case 'json':
        jsonCandidates.push(entry);
        break;
      case 'image': {
        const data = block.data;
        const mimeType = block.mimeType ?? 'image/png';
        if (typeof data === 'string' && typeof mimeType === 'string') images.push({ data, mimeType });
        break;
      }
      case 'resource':
        addResource(block.resource);
        break;
      case 'text':
      case 'markdown': {
        const text = asString(entry);
        if (text !== null) addText(text, block.type === 'markdown');
        break;
      }
    }
  }
  const blockCount = (envelope.content?.length ?? 0) + resources.length;
  const hasOtherPayload = blockCount > textEntries.length || envelope.structuredContent != null;
  if (hasOtherPayload && textEntries.every((text) => text === '')) {
    textEntries.length = 0;
    markdownEntries.length = 0;
  }
  return { ...envelope, textEntries, markdownEntries, jsonCandidates, images };
}

function unwrapJsonEnvelope(record: object): unknown {
  if ('json' in record) {
    return record.json;
  }
  if ('data' in record) {
    return Object.keys(record).length === 1 ? record.data : record;
  }
  return undefined;
}

function parseStructuredContent(value: unknown): unknown {
  if (value === undefined || value === null || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  const normalized = normalizeSupportedJson(value);
  if (typeof normalized === 'string' && /^[[{]/.test(normalized.trim())) {
    return tryParseJson(normalized) ?? normalized;
  }
  if (typeof normalized !== 'object') return normalized;
  const unwrapped = unwrapJsonEnvelope(normalized);
  return unwrapped === undefined ? normalized : unwrapped;
}

// An undefined result means no JSON was recovered; null is valid JSON data.
function tryParseJson(value: unknown): unknown {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'object') {
    const unwrapped = unwrapJsonEnvelope(value);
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

export function createCallResult<T = unknown>(raw: T): CallResult<T> {
  let cachedContent: CollectedCallContent | undefined;
  const getCollectedContent = () => (cachedContent ??= collectCallContent(raw));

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
      return collected.textEntries.length ? collected.textEntries.join(joiner) : asString(collected.structuredContent);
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
      return collected.markdownEntries.length ? collected.markdownEntries.join(joiner) : null;
    },
    json<J = unknown>() {
      const collected = getCollectedContent();
      const parsedStructured = parseStructuredContent(collected.structuredContent);
      if (parsedStructured !== undefined) {
        return parsedStructured as J;
      }
      const jsonCandidates = collected.jsonCandidates.map(tryParseJson).filter((value) => value !== undefined);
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
      for (const kind of ['text', 'markdown'] as const) {
        const content = this[kind]?.();
        if (typeof content !== 'string') continue;
        const parsed = tryParseJson(content);
        if (parsed !== undefined) return parsed as J;
      }
      return null;
    },
    images() {
      const { images } = getCollectedContent();
      return images.length ? images : null;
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
