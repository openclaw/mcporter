import type { GeneratedOption } from './generate/tools.js';
import { cyanText, extraDimText, yellowText } from './terminal.js';

const DEFAULT_WRAP_WIDTH = 100;

export function buildDocComment(
  description: string | undefined,
  options: GeneratedOption[],
  opts?: { colorize?: boolean }
): string[] | undefined {
  const colorize = opts?.colorize !== false;
  const descriptionLines = description?.split(/\r?\n/) ?? [];
  const paramDocs = options.filter((option) => option.description);
  if (descriptionLines.every((line) => line.trim().length === 0) && paramDocs.length === 0) {
    return undefined;
  }
  const tint = colorize ? extraDimText : (value: string): string => value;
  const lines = [tint('/**')];

  for (const line of descriptionLines) {
    for (const segment of wrapCommentText(line)) lines.push(tint(` * ${segment}`));
  }
  if (lines.length > 1 && paramDocs.length > 0) {
    lines.push(tint(' *'));
  }
  for (const option of paramDocs) {
    const name = option.property + (option.required ? '' : '?');
    const label = `@param ${name}`;
    const prefix = tint(` * ${' '.repeat(label.length + 1)}`);
    const width = DEFAULT_WRAP_WIDTH - label.length - 1;
    const [first = '', ...rest] = option.description?.split(/\r?\n/) ?? [];
    const [start, ...continuations] = wrapCommentText(first, width);
    const heading = colorize ? yellowText('@param ') + cyanText(name) : label;
    lines.push(tint(' * ') + heading + (start ? tint(` ${start}`) : ''));
    for (const line of continuations) lines.push(prefix + tint(line));
    for (const text of rest) {
      for (const line of wrapCommentText(text, width)) lines.push(prefix + tint(line));
    }
  }
  lines.push(tint(' */'));
  return lines;
}

export function wrapCommentText(text: string, width = DEFAULT_WRAP_WIDTH): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    if (!word) continue;
    if (current && current.length + 1 + word.length > width) {
      lines.push(current);
      current = '';
    }
    current = current ? `${current} ${word}` : word;
  }
  if (current) lines.push(current);
  return lines;
}
