const terminalControls = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu;

export function terminalJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(terminalControls, (char) =>
    char === '\n' ? char : unicodeLiteral(char)
  );
}

export function terminalLiteral(text: string): string {
  return text.replace(terminalControls, unicodeLiteral);
}

export function terminalChoice(value: string): string {
  return !value || /["\\|]/u.test(value) || value !== value.trim() || value.search(terminalControls) !== -1
    ? terminalJson(value)
    : value;
}

function unicodeLiteral(char: string): string {
  return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

export function plainTerminalText(value: string): string {
  if (value.search(terminalControls) === -1) return value;
  return stripAnsiSequences(value).replace(terminalControls, (char) => (/[\r\n\t\u2028\u2029]/u.test(char) ? ' ' : ''));
}

function stripAnsiSequences(value: string): string {
  let output = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x9b) {
      index = consumeControlSequence(value, index + 1);
      continue;
    }
    if (code !== 0x1b) {
      output += value[index];
      continue;
    }

    const introducer = value.charAt(index + 1);
    if (introducer === '[') {
      index = consumeControlSequence(value, index + 2);
    } else if (introducer === ']' || introducer === 'P' || introducer === '^' || introducer === '_') {
      index = consumeStringSequence(value, index + 2, introducer === ']');
    } else if (introducer) {
      index += 1;
    }
  }
  return output;
}

function consumeControlSequence(value: string, start: number): number {
  for (let index = start; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) {
      return index;
    }
  }
  return value.length;
}

function consumeStringSequence(value: string, start: number, allowBell: boolean): number {
  for (let index = start; index < value.length; index += 1) {
    if (allowBell && value.charCodeAt(index) === 0x07) {
      return index;
    }
    if (value.charCodeAt(index) === 0x1b && value.charAt(index + 1) === '\\') {
      return index + 1;
    }
  }
  return value.length;
}
