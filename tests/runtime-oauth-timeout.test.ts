import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OAuthTimeoutError, waitForAuthorizationResponseWithTimeout } from '../src/runtime/oauth.js';

describe('OAuth callback deadline', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects when the authorization code does not arrive before the timeout', async () => {
    const pending = Promise.withResolvers<string>();
    const session = { waitForAuthorizationCode: () => pending.promise };
    const promise = waitForAuthorizationResponseWithTimeout(session, logger, 'fake', 1_000);
    const expectation = expect(promise).rejects.toBeInstanceOf(OAuthTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    await expectation;
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('timed out after 1s'));
  });

  it('accepts legacy code-only sessions and clears the timeout', async () => {
    const session = { waitForAuthorizationCode: async () => 'abc123' };
    await expect(waitForAuthorizationResponseWithTimeout(session, logger, 'fake', 1_000)).resolves.toEqual({
      code: 'abc123',
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('prefers the full response when the session supplies the issuer', async () => {
    const response = { code: 'abc123', iss: 'https://issuer.example' };
    const session = { waitForAuthorizationCode: vi.fn(), waitForAuthorizationResponse: async () => response };
    await expect(waitForAuthorizationResponseWithTimeout(session, logger)).resolves.toEqual(response);
    expect(session.waitForAuthorizationCode).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
