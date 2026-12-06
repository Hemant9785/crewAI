// @ts-check
import { describe, expect, it } from 'vitest';
import { POST, routeOf } from '../api/auth.js';

const req = (/** @type {string} */ url) => new Request(url, { method: 'POST', body: '{}' });

describe('/api/auth routing (one function for every auth route)', () => {
  it('reads the route from the rewrite query or the path', () => {
    expect(routeOf(req('https://b.test/api/auth?route=cli/token'))).toBe('cli/token');
    expect(routeOf(req('https://b.test/api/auth/sessions/revoke'))).toBe('sessions/revoke');
    expect(routeOf(req('https://b.test/api/auth/cli/approve/'))).toBe('cli/approve');
  });

  it('answers 404 for unknown routes without loading the services', async () => {
    for (const r of ['nope', 'cli', 'constructor', '__proto__', 'cli/approve/extra', '']) {
      const res = await POST(req(`https://b.test/api/auth?route=${encodeURIComponent(r)}`));
      expect(res.status).toBe(404);
    }
  });
});
