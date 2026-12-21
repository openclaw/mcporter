import { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { __oauthInternals } from '../src/oauth.js';

describe('openExternal', () => {
  const url = 'https://example.com/auth?q="quoted"&redirect_uri=http://127.0.0.1:1234/callback';
  it.each([
    ['darwin', 'open', [url]],
    ['linux', 'xdg-open', [url]],
    ['win32', 'rundll32', ['url.dll,FileProtocolHandler', url]],
  ] as const)('passes the URL as a single argument and handles a missing helper on %s', (platform, command, args) => {
    const child = new ChildProcess();
    const unref = vi.spyOn(child, 'unref').mockImplementation(() => {});
    const launch = vi.fn(() => child);
    __oauthInternals.openExternal(url, platform, launch);
    expect(launch).toHaveBeenCalledWith(command, args, {
      stdio: 'ignore',
      detached: true,
      ...(platform === 'win32' ? { windowsHide: true } : {}),
    });
    expect(unref).toHaveBeenCalledOnce();
    expect(() => child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))).not.toThrow();
  });
  it('allows the printed URL fallback when spawning fails synchronously', () => {
    expect(() =>
      __oauthInternals.openExternal(url, 'linux', () => {
        throw new Error('headless');
      })
    ).not.toThrow();
  });
});
