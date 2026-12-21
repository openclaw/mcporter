import { describe, expect, it } from 'vitest';
import { expandHome, resolveEnvPlaceholders, resolveEnvValue } from '../src/env.js';

describe('environment helpers', () => {
  it('expands only supported home prefixes and coerces primitive env values', () => {
    expect(expandHome('~')).not.toBe('~');
    expect(expandHome('~someone/file')).toBe('~someone/file');
    expect(resolveEnvValue(42)).toBe('42');
  });

  it('resolves direct variables, defaults, empty values, and missing diagnostics', () => {
    const env = { MCPORTER_ENV_PRESENT: 'present', MCPORTER_ENV_EMPTY: '' };
    expect(resolveEnvPlaceholders('$env:MCPORTER_ENV_PRESENT', env)).toBe('present');
    expect(resolveEnvValue('${MCPORTER_ENV_EMPTY:-fallback}', env)).toBe('fallback');
    expect(resolveEnvPlaceholders('${MCPORTER_ENV_EMPTY}', env)).toBe('');
    expect(() => resolveEnvPlaceholders('$env:MCPORTER_ENV_MISSING', env)).toThrow(
      "Environment variable 'MCPORTER_ENV_MISSING' is required"
    );
    expect(() => resolveEnvPlaceholders('${MISSING_Z}-${MISSING_A}', env)).toThrow('MISSING_A, MISSING_Z');
  });

  it('rejects unsupported braced env placeholders with supported alternatives', () => {
    expect(() => resolveEnvPlaceholders('Bearer ${env:MCPORTER_TOKEN}', { MCPORTER_TOKEN: 'secret' })).toThrow(
      "Unsupported environment placeholder '${env:MCPORTER_TOKEN}'. Use '${VAR}', '${VAR:-fallback}', or whole-value '$env:VAR'."
    );
    expect(() => resolveEnvValue('${env:MCPORTER_TOKEN}', { MCPORTER_TOKEN: 'secret' })).toThrow(
      'Unsupported environment placeholder'
    );
    expect(resolveEnvPlaceholders('Bearer literal env:MCPORTER_TOKEN')).toBe('Bearer literal env:MCPORTER_TOKEN');
  });

  it('uses a fallback for absent variables and prefers a populated value', () => {
    const token = '${URL:-http://localhost:3301}';
    expect(resolveEnvValue(token, {})).toBe('http://localhost:3301');
    expect(resolveEnvValue(token, { URL: 'custom' })).toBe('custom');
    expect(resolveEnvPlaceholders('Bearer ${TOKEN}', { TOKEN: 'abc' })).toBe('Bearer abc');
    const url = 'https://${HOST:-example.com}/mcp';
    expect(resolveEnvPlaceholders(url, {})).toBe('https://example.com/mcp');
    expect(resolveEnvPlaceholders(url, { HOST: 'api.example.test' })).toBe('https://api.example.test/mcp');
  });
});
