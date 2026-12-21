const forceColorRaw = process.env.FORCE_COLOR?.toLowerCase();
const forceDisableColor = forceColorRaw === '0' || forceColorRaw === 'false';
const forceEnableColor =
  forceColorRaw === '1' || forceColorRaw === 'true' || forceColorRaw === '2' || forceColorRaw === '3';
const hasNoColor = process.env.NO_COLOR !== undefined;

export const supportsAnsiColor =
  !hasNoColor && (forceEnableColor || (!forceDisableColor && Boolean(process.stdout?.isTTY)));

function colorize(code: number | string, text: string): string {
  if (!supportsAnsiColor) {
    return text;
  }
  return `\u001B[${code}m${text}\u001B[0m`;
}

export const dimText = (text: string): string => colorize(90, text);
export const yellowText = (text: string): string => colorize(33, text);
export const redText = (text: string): string => colorize(31, text);
export const extraDimText = (text: string): string => colorize('38;5;244', text);
export const cyanText = (text: string): string => colorize(36, text);
export const boldText = (text: string): string => colorize(1, text);

const isCI = Boolean(process.env.CI && process.env.CI !== '0' && process.env.CI.toLowerCase() !== 'false');
const spinnerDisabled = process.env.MCPORTER_NO_SPINNER === '1';

export const supportsSpinner = Boolean(process.stdout?.isTTY && !isCI && !spinnerDisabled);
