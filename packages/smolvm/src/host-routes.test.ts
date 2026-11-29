import { describe, expect, it } from 'vite-plus/test';

import { hasUnexpectedHostRoutes } from './host-routes.ts';

const DENIED = ['10.0.0.0/8', '169.254.0.0/16', '127.0.0.0/8', 'fc00::/7', 'fe80::/10', '::1/128'];

describe('hasUnexpectedHostRoutes', () => {
  it('accepts no routes', () => {
    expect(hasUnexpectedHostRoutes(undefined, DENIED)).toBe(false);
    expect(hasUnexpectedHostRoutes(null, DENIED)).toBe(false);
    expect(hasUnexpectedHostRoutes([], DENIED)).toBe(false);
  });

  it('accepts public single-host routes', () => {
    expect(
      hasUnexpectedHostRoutes(
        ['93.184.215.14/32', '2606:2800:21f:cb07:6820:80da:af6b:8b2c/128', '2001:db8::1/128'],
        DENIED,
      ),
    ).toBe(false);
  });

  it('refuses routes wider than one host', () => {
    expect(hasUnexpectedHostRoutes(['93.184.215.0/24'], DENIED)).toBe(true);
    expect(hasUnexpectedHostRoutes(['0.0.0.0/0'], DENIED)).toBe(true);
    expect(hasUnexpectedHostRoutes(['2606:2800::/32'], DENIED)).toBe(true);
  });

  it('refuses host routes inside a denied range, including IPv4-mapped forms', () => {
    expect(hasUnexpectedHostRoutes(['10.1.2.3/32'], DENIED)).toBe(true);
    expect(hasUnexpectedHostRoutes(['169.254.169.254/32'], DENIED)).toBe(true);
    expect(hasUnexpectedHostRoutes(['::ffff:10.1.2.3/128'], DENIED)).toBe(true);
    expect(hasUnexpectedHostRoutes(['::ffff:a01:203/128'], DENIED)).toBe(true);
    expect(hasUnexpectedHostRoutes(['fd7a:115c:a1e0::1/128'], DENIED)).toBe(true);
    expect(hasUnexpectedHostRoutes(['fe80::1/128'], DENIED)).toBe(true);
    expect(hasUnexpectedHostRoutes(['::1/128'], DENIED)).toBe(true);
  });

  it('refuses malformed entries and lists', () => {
    for (const value of [
      'api.example.com',
      {},
      [42],
      ['api.example.com/32'],
      ['93.184.215.14'],
      ['256.1.1.1/32'],
      ['01.2.3.4/32'],
      ['1.2.3.4/33'],
      ['1:2:3:4:5:6:7:8:9/128'],
      ['1::2::3/128'],
      ['93.184.215.14/032x'],
    ]) {
      expect(hasUnexpectedHostRoutes(value, DENIED)).toBe(true);
    }
  });

  it('refuses every route when a denied range cannot be parsed', () => {
    expect(hasUnexpectedHostRoutes(['93.184.215.14/32'], ['not-a-cidr'])).toBe(true);
  });
});
