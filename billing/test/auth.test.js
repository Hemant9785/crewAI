// @ts-check
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { challengeFor, CODE_MS, createAuthService, SESSION_IDLE_MS, sha256 } from '../src/auth.js';

const WEB_TOKEN = 'w'.repeat(40);
const OTHER_TOKEN = 'o'.repeat(40);

function world() {
  let now = Date.parse('2026-12-06T10:00:00Z');
  /** @type {Map<string, any>} */
  const logins = new Map();
  /** @type {Map<string, any>} */
  const sessions = new Map();
  const users = new Map([
    ['u1', { email: 'one@example.com', name: 'One', disabled: false }],
    ['u2', { email: 'two@example.com', name: 'Two', disabled: false }],
  ]);
  /** @type {import('../src/auth.js').AuthStore} */
  const store = {
    saveLogin: async (h, r) => void logins.set(h, r),
    takeLogin: async (h) => {
      const r = logins.get(h) ?? null;
      logins.delete(h);
      return r;
    },
    saveSession: async (h, r) => void sessions.set(h, r),
    session: async (h) => sessions.get(h) ?? null,
    touchSession: async (h, at) => void (sessions.get(h).lastUsedAt = at),
    deleteSession: async (h) => void sessions.delete(h),
    sessionsOf: async (uid) => [...sessions.entries()].filter(([, r]) => r.uid === uid).map(([hash, rec]) => ({ hash, rec })),
  };
  const svc = createAuthService({
    store,
    now: () => now,
    verifyToken: async (t) => {
      if (t === WEB_TOKEN) return 'u1';
      if (t === OTHER_TOKEN) return 'u2';
      throw new Error('bad');
    },
    mintToken: async (uid) => `custom-token-for-${uid}`,
    user: async (uid) => users.get(uid) ?? null,
  });
  return { svc, logins, sessions, users, advance: (/** @type {number} */ ms) => (now += ms) };
}

/** @param {unknown} body */
const post = (body, token = '') =>
  new Request('https://billing.test/api', { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });
const status = async (/** @type {Promise<unknown>} */ p) => p.then(() => 200, (/** @type {any} */ e) => e.status ?? 500);
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: challengeFor(verifier) };
};

/** Signs a person in the way crewai does and returns the session. @param {ReturnType<typeof world>} w */
async function signIn(w, token = WEB_TOKEN) {
  const p = pkce();
  const { code } = await w.svc.cliApprove(post({ challenge: p.challenge }, token));
  return w.svc.cliToken(post({ code, verifier: p.verifier, device: 'crewai on Windows' }));
}

describe('crewai browser sign-in', () => {
  it('trades a code from the website and the verifier for a session, then the session for sign-in tokens', async () => {
    const w = world();
    const p = pkce();
    const { code } = await w.svc.cliApprove(post({ challenge: p.challenge }, WEB_TOKEN));
    expect(code).toMatch(/^[A-Z2-9]{10}$/);
    // Typed by hand: lower case with a dash still works.
    const typed = `${code.slice(0, 5)}-${code.slice(5)}`.toLowerCase();
    const res = await w.svc.cliToken(post({ code: typed, verifier: p.verifier, device: 'crewai on Windows' }));
    expect(res).toMatchObject({ token: 'custom-token-for-u1', uid: 'u1', email: 'one@example.com', name: 'One' });
    expect(res.session).toMatch(/^cs_[A-Za-z0-9_-]{43}$/);
    // Only hashes are stored.
    expect([...w.sessions.keys()]).toEqual([sha256(res.session)]);
    expect(JSON.stringify([...w.sessions.values()])).not.toContain(res.session);
    expect(await w.svc.cliRefresh(post({ session: res.session }))).toMatchObject({ token: 'custom-token-for-u1', uid: 'u1' });
  });

  it('makes a code useless without the verifier, and usable once only', async () => {
    const w = world();
    const p = pkce();
    const { code } = await w.svc.cliApprove(post({ challenge: p.challenge }, WEB_TOKEN));
    // Someone who saw the code but has another verifier: refused, and the code is spent.
    expect(await status(w.svc.cliToken(post({ code, verifier: pkce().verifier })))).toBe(400);
    expect(await status(w.svc.cliToken(post({ code, verifier: p.verifier })))).toBe(400);
    const again = await w.svc.cliApprove(post({ challenge: p.challenge }, WEB_TOKEN));
    expect(await status(w.svc.cliToken(post({ code: again.code, verifier: p.verifier })))).toBe(200);
    expect(await status(w.svc.cliToken(post({ code: again.code, verifier: p.verifier })))).toBe(400);
  });

  it('expires codes after five minutes', async () => {
    const w = world();
    const p = pkce();
    const { code } = await w.svc.cliApprove(post({ challenge: p.challenge }, WEB_TOKEN));
    w.advance(CODE_MS + 1);
    expect(await status(w.svc.cliToken(post({ code, verifier: p.verifier })))).toBe(400);
  });

  it('refuses the website step when signed out or with a malformed challenge', async () => {
    const w = world();
    expect(await status(w.svc.cliApprove(post({ challenge: pkce().challenge })))).toBe(401);
    expect(await status(w.svc.cliApprove(post({ challenge: pkce().challenge }, 'z'.repeat(40))))).toBe(401);
    for (const challenge of ['short', 'x'.repeat(43) + '=', 'a'.repeat(42) + '/', 42, null]) {
      expect(await status(w.svc.cliApprove(post({ challenge }, WEB_TOKEN)))).toBe(400);
    }
    expect(await status(w.svc.cliApprove(new Request('https://b/', { method: 'POST', headers: { authorization: `Bearer ${WEB_TOKEN}` }, body: '[]' })))).toBe(400);
    expect(w.logins.size).toBe(0);
  });

  it('refuses malformed codes, verifiers and sessions without touching the store', async () => {
    const w = world();
    expect(await status(w.svc.cliToken(post({ code: 'ABC', verifier: pkce().verifier })))).toBe(400);
    expect(await status(w.svc.cliToken(post({ code: 'ABCDEFGHJK', verifier: 'short' })))).toBe(400);
    expect(await status(w.svc.cliToken(post({ code: 'ABCDEFGHJK', verifier: pkce().verifier })))).toBe(400); // unknown
    for (const session of ['', 'cs_short', 'xx_' + 'a'.repeat(43), 5]) expect(await status(w.svc.cliRefresh(post({ session })))).toBe(401);
    expect(await status(w.svc.cliRefresh(post({ session: 'cs_' + 'a'.repeat(43) })))).toBe(401); // unknown
  });

  it('keeps each person separate: a code approved by one person signs in only that person', async () => {
    const w = world();
    const one = await signIn(w);
    const two = await signIn(w, OTHER_TOKEN);
    expect(one.uid).toBe('u1');
    expect(two.uid).toBe('u2');
    expect((await w.svc.cliRefresh(post({ session: two.session }))).token).toBe('custom-token-for-u2');
  });

  it('signs out a session for good, and treats repeat sign-outs as done', async () => {
    const w = world();
    const s = await signIn(w);
    expect(await w.svc.cliLogout(post({ session: s.session }))).toEqual({ message: 'Signed out.' });
    expect(await status(w.svc.cliRefresh(post({ session: s.session })))).toBe(401);
    expect(await status(w.svc.cliLogout(post({ session: s.session })))).toBe(200);
    expect(await status(w.svc.cliLogout(post({ session: 'junk' })))).toBe(200);
  });

  it('ends sessions unused for 90 days, and keeps used ones alive', async () => {
    const w = world();
    const s = await signIn(w);
    w.advance(SESSION_IDLE_MS - 1000);
    expect(await status(w.svc.cliRefresh(post({ session: s.session })))).toBe(200); // used: the clock restarts
    w.advance(SESSION_IDLE_MS - 1000);
    expect(await status(w.svc.cliRefresh(post({ session: s.session })))).toBe(200);
    w.advance(SESSION_IDLE_MS + 1);
    expect(await status(w.svc.cliRefresh(post({ session: s.session })))).toBe(401);
    expect(w.sessions.size).toBe(0);
  });

  it('stops a disabled or deleted account from signing in or staying signed in', async () => {
    const w = world();
    const s = await signIn(w);
    w.users.set('u1', { email: 'one@example.com', name: 'One', disabled: true });
    expect(await status(w.svc.cliRefresh(post({ session: s.session })))).toBe(403);
    expect(w.sessions.size).toBe(0);
    expect(await status(w.svc.cliApprove(post({ challenge: pkce().challenge }, WEB_TOKEN)))).toBe(403);
    w.users.delete('u2');
    expect(await status(signIn(w, OTHER_TOKEN))).toBe(403);
  });

  it('lists only your own computers on the website and signs one out, never someone else\'s', async () => {
    const w = world();
    const mine = await signIn(w);
    w.advance(1000);
    await signIn(w); // a second computer
    const theirs = await signIn(w, OTHER_TOKEN);
    const { sessions } = await w.svc.sessions(post({}, WEB_TOKEN));
    expect(sessions).toHaveLength(2);
    expect(sessions[0].lastUsedAt).toBeGreaterThanOrEqual(sessions[1].lastUsedAt);
    expect(sessions.map((s) => s.id)).toContain(sha256(mine.session));
    expect(sessions.map((s) => s.id)).not.toContain(sha256(theirs.session));
    expect(JSON.stringify(sessions)).not.toContain(mine.session); // never the secret itself
    expect(sessions[0]).toMatchObject({ device: 'crewai on Windows' });
    // Someone else's computer: refused as if it did not exist.
    expect(await status(w.svc.revokeSession(post({ id: sha256(theirs.session) }, WEB_TOKEN)))).toBe(404);
    expect(await status(w.svc.cliRefresh(post({ session: theirs.session })))).toBe(200);
    expect(await status(w.svc.revokeSession(post({ id: 'abc' }, WEB_TOKEN)))).toBe(400);
    expect(await status(w.svc.revokeSession(post({ id: sha256(mine.session) })))).toBe(401);
    await w.svc.revokeSession(post({ id: sha256(mine.session) }, WEB_TOKEN));
    expect(await status(w.svc.cliRefresh(post({ session: mine.session })))).toBe(401);
    expect((await w.svc.sessions(post({}, WEB_TOKEN))).sessions).toHaveLength(1);
    expect(await status(w.svc.sessions(post({})))).toBe(401);
  });

  it('cleans the device label', async () => {
    const w = world();
    const p = pkce();
    const { code } = await w.svc.cliApprove(post({ challenge: p.challenge }, WEB_TOKEN));
    await w.svc.cliToken(post({ code, verifier: p.verifier, device: '<script>alert(1)</script>' + 'x'.repeat(100) }));
    const [rec] = [...w.sessions.values()];
    expect(rec.device).not.toMatch(/[<>]/);
    expect(rec.device.length).toBeLessThanOrEqual(64);
  });
});
