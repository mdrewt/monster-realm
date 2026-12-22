// isOwnUrl: a URL is the app's own only at <scheme>://app with no port and no userinfo.
import { describe, expect, it } from 'vitest';
import { APP_HOST, isOwnUrl } from './origin';

describe('isOwnUrl', () => {
  it('[lpw-11.2] names the app host app', () => {
    expect(APP_HOST).toBe('app');
  });

  it.each([
    'mr://app/',
    'mr://app/index.html?x#y',
  ])('[lpw-11.2] accepts %s for scheme mr', (url) => {
    expect(isOwnUrl(url, 'mr')).toBe(true);
  });

  it('[lpw-11.2] accepts mr-shell://app/ for scheme mr-shell', () => {
    expect(isOwnUrl('mr-shell://app/', 'mr-shell')).toBe(true);
  });

  // Several of these share Node's opaque origin "null", so an origin comparison would pass them.
  it.each([
    'mr://appx/',
    'mr://app:99/',
    'mr://u@app/',
    'mr://u:p@app/',
    'mr://APP.evil/',
    'mr-shell://app/',
    'file:///etc/passwd',
    'data:text/html,x',
    'blob:mr://app/1',
    'about:blank',
    'https://example.com/',
    'https://app/',
    'javascript:1',
    '',
    'not a url',
  ])('[lpw-11.2] refuses %j for scheme mr', (url) => {
    expect(isOwnUrl(url, 'mr')).toBe(false);
  });

  it('[lpw-11.2] refuses mr://app/ for scheme mr-shell', () => {
    expect(isOwnUrl('mr://app/', 'mr-shell')).toBe(false);
  });
});
