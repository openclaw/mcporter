import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/client';

function generations<T extends object>(field: string) {
  function generation(value: T): string | undefined {
    const marker = (value as Record<string, unknown>)[field];
    return typeof marker === 'string' && marker.length > 0 ? marker : undefined;
  }

  function publicValue(value: T): T {
    const copy = { ...value };
    Reflect.deleteProperty(copy, field);
    return copy;
  }

  function stamp(value: T): T {
    return { ...publicValue(value), [field]: generation(value) ?? randomUUID() };
  }

  // Recovery needs the marker, but it must not be sent to the SDK or serialized.
  function hide(value: T): T {
    const marker = generation(value);
    if (!marker) return value;
    return Object.defineProperty(publicValue(value), field, { value: marker, enumerable: false });
  }

  function sameValue(left: T, right: T): boolean {
    return isDeepStrictEqual(publicValue(left), publicValue(right));
  }

  function sameGeneration(current: T | undefined, expected: T): boolean {
    if (!current) return false;
    const marker = generation(current);
    if (marker !== generation(expected)) return false;
    // Legacy snapshots have no marker. Compare every field, including malformed markers.
    return marker === undefined ? isDeepStrictEqual(current, expected) : sameValue(current, expected);
  }

  return { stamp, hide, sameValue, sameGeneration };
}

export const {
  stamp: withOAuthTokenGeneration,
  hide: withHiddenOAuthTokenGeneration,
  sameValue: sameOAuthTokenValue,
  sameGeneration: sameOAuthTokenGeneration,
} = generations<OAuthTokens>('__mcporter_generation');

export const {
  stamp: withOAuthClientGeneration,
  hide: withHiddenOAuthClientGeneration,
  sameValue: sameOAuthClientValue,
  sameGeneration: sameOAuthClientGeneration,
} = generations<OAuthClientInformationMixed>('__mcporter_client_generation');
