// The patched SDK owns this parser so wire decoding and local JSON use the same contract.
export {
  parseJsonWithPrecision,
  parseNumberWithPrecision,
  UnsupportedNumericPrecisionError,
} from '@modelcontextprotocol/client/precision';

import { parseJsonWithPrecision, UnsupportedNumericPrecisionError } from '@modelcontextprotocol/client/precision';

// Normalize once at the caller boundary: JSON serialization may invoke custom toJSON methods.
export function normalizeSupportedJson<T>(value: T, property?: string): T | undefined {
  const serialized = JSON.stringify(property === undefined ? value : { [property]: value }, (_key, entry: unknown) => {
    if (entry !== null && typeof entry === 'object') {
      let boxedNumber = false;
      try {
        Number.prototype.valueOf.call(entry);
        boxedNumber = true;
      } catch {
        /* Only boxed numbers have the required internal slot. */
      }
      if (boxedNumber) entry = +(entry as unknown as number);
    }
    if (typeof entry === 'number') assertSupportedNumbers(entry);
    return entry;
  });
  if (serialized === undefined) return undefined;
  const parsed = parseJsonWithPrecision(serialized);
  return property === undefined ? (parsed as T) : (parsed as Record<string, T>)[property];
}

export function assertSupportedNumbers(value: unknown, seen = new WeakSet<object>()): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      throw new UnsupportedNumericPrecisionError();
    }
  } else if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const entry of Object.values(value)) assertSupportedNumbers(entry, seen);
  }
}
