import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalStore } from './config.js';
import { browserLogin, challengeFor, refreshSignIn, SignInError, type BrowserLoginOptions } from './login.js';
import { OpsError } from './ops.js';
import { connectSignedIn } from './signIn.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'crewai-login-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SESSION = `cs_${'s'.repeat(43)}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fake sign-in service: accepts `good` codes whose verifier matches the challenge in the opened link. */
function service(good = 'ABCDE23456') {
  const calls: { path: string; body: Record<string, string> }[] = [];
  let challenge = '';
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
    calls.push({ path, body });
    if (path === '/api/auth/cli/token') {
      if (body.code !== good || challengeFor(body.verifier ?? '') !== challenge) return json({ error: 'bad-code', message: 'That code is used up or expired.' }, 400);
      return json({ session: SESSION, token: 'custom-token', uid: 'u1', email: 'one@example.com', name: 'One' });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fetchImpl, calls, setChallengeFrom: (link: string) => (challenge = new URL(link).searchParams.get('challenge') ?? '') };
}

/** Scripted person: answers questions in order; `null` ends input; a missing answer waits forever. */
function person(answers: (string | null)[]) {
  const said: string[] = [];
  const opened: string[] = [];
  const io: Pick<BrowserLoginOptions, 'say' | 'ask' | 'open'> = {
    say: (l) => void said.push(l),
    ask: () => (answers.length ? Promise.resolve(answers.shift()!) : new Promise(() => {})),
    open: (u) => (opened.push(u), true),
  };
  return { io, said, opened };
}

const linkFrom = (said: string[]) => said.find((l) => l.includes('/login?'))!.trim();

describe('crewai login (browser)', () => {
  it('opens the sign-in page on Enter and finishes when the browser hands the code back to this computer', async () => {
    const svc = service();
    const p = person(['']);
    const done = browserLogin({ siteUrl: 'https://aimeet.test', authUrl: 'https://auth.test', fetch: svc.fetchImpl, ...p.io });
    await new Promise((r) => setTimeout(r, 50));
    const link = linkFrom(p.said);
    svc.setChallengeFrom(link);
    expect(p.opened).toEqual([link]);
    const q = new URL(link).searchParams;
    expect(q.get('challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // A request with another state is refused and does not finish the sign-in.
    const port = q.get('port');
    const wrong = await fetch(`http://127.0.0.1:${port}/callback?code=ABCDE23456&state=someone-else-state`);
    expect(wrong.status).toBe(400);
    const ok = await fetch(`http://127.0.0.1:${port}/callback?code=abcde-23456&state=${q.get('state')}`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('signed in to crewai');
    const r = await done;
    expect(r).toMatchObject({ session: SESSION, token: 'custom-token', uid: 'u1', email: 'one@example.com' });
    // The verifier is sent only to the sign-in service, never in the link.
    const sent = svc.calls.find((c) => c.path === '/api/auth/cli/token')!.body;
    expect(link).not.toContain(sent.verifier!);
    expect(sent.code).toBe('ABCDE23456');
    // The listener is closed afterwards.
    await expect(fetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow();
  });

  it('accepts a typed code, explains a wrong one, and asks again after a spent one', async () => {
    const svc = service();
    const p = person(['not a code', 'ZZZZZ99999', 'abcde 23456']);
    const done = browserLogin({ siteUrl: 'https://aimeet.test', authUrl: 'https://auth.test', fetch: svc.fetchImpl, listen: false, ...p.io });
    svc.setChallengeFrom(linkFrom(p.said));
    const r = await done;
    expect(r.uid).toBe('u1');
    expect(p.said.join('\n')).toContain('That is not a code');
    expect(p.said.join('\n')).toContain('used up or expired');
    expect(new URL(linkFrom(p.said)).searchParams.has('port')).toBe(false);
    expect(p.opened).toEqual([]);
  });

  it('stops when input ends', async () => {
    const p = person([null]);
    await expect(browserLogin({ siteUrl: 'https://aimeet.test', authUrl: 'https://auth.test', fetch: service().fetchImpl, listen: false, ...p.io }))
      .rejects.toMatchObject({ code: 'cancelled' });
  });

  it('refuses an answer from the service that is not a session', async () => {
    const p = person(['ABCDE23456']);
    const bad = (async () => json({ session: 'nope', token: 't', uid: 'u1' })) as unknown as typeof fetch;
    await expect(browserLogin({ siteUrl: 'https://aimeet.test', authUrl: 'https://auth.test', fetch: bad, listen: false, ...p.io }))
      .rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('staying signed in', () => {
  const answer = (body: unknown, status = 200) => (async () => json(body, status)) as unknown as typeof fetch;

  it('trades the session for a sign-in, and tells an ended session from a service problem', async () => {
    await expect(refreshSignIn('https://auth.test', SESSION, answer({ token: 't', uid: 'u1', email: 'e' }))).resolves.toMatchObject({ token: 't', uid: 'u1' });
    await expect(refreshSignIn('https://auth.test', SESSION, answer({ message: 'You were signed out.' }, 401))).rejects.toMatchObject({ code: 'signed-out' });
    await expect(refreshSignIn('https://auth.test', SESSION, answer({}, 503))).rejects.toMatchObject({ code: 'unavailable' });
    await expect(refreshSignIn('https://auth.test', SESSION, answer({ token: 't', uid: '../x' }))).rejects.toBeInstanceOf(SignInError);
    const offline = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    await expect(refreshSignIn('https://auth.test', SESSION, offline)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('never opens a browser for commands run by coding agents', async () => {
    const store = new LocalStore(tmp());
    const cfg = { apiKey: 'k', projectId: 'p', billingUrl: 'https://auth.test', fetch: answer({}, 500) };
    await expect(connectSignedIn(cfg, store)).rejects.toMatchObject({ code: 'not-signed-in' });
    // An ended session is forgotten and reported the same way.
    store.saveSignIn({ session: SESSION, uid: 'u1', email: 'one@example.com', name: '', savedAt: 1 });
    await expect(connectSignedIn({ ...cfg, fetch: answer({ message: 'You were signed out.' }, 401) }, store)).rejects.toMatchObject({ code: 'not-signed-in' });
    expect(store.savedSignIn()).toBeNull();
    // A service problem keeps the session.
    store.saveSignIn({ session: SESSION, uid: 'u1', email: 'one@example.com', name: '', savedAt: 1 });
    await expect(connectSignedIn(cfg, store)).rejects.toBeInstanceOf(OpsError);
    expect(store.savedSignIn()?.session).toBe(SESSION);
  });

  it('ignores a damaged or foreign session file', () => {
    const dir = tmp();
    const store = new LocalStore(dir);
    for (const bad of ['{', '[]', JSON.stringify({ session: 'stolen-token', uid: 'u1' }), JSON.stringify({ session: SESSION })]) {
      writeFileSync(join(dir, 'session.json'), bad);
      expect(store.savedSignIn()).toBeNull();
    }
    store.saveSignIn({ session: SESSION, uid: 'u1', email: 'a@b.c', name: 'A', savedAt: 5 });
    expect(store.savedSignIn()).toEqual({ session: SESSION, uid: 'u1', email: 'a@b.c', name: 'A', savedAt: 5 });
    store.clearSignIn();
    expect(store.savedSignIn()).toBeNull();
  });

  it('starts team settings fresh when a different account signs in, and keeps them for the same one', () => {
    const store = new LocalStore(tmp());
    store.useTeam('t1', 'Acme', 'boss');
    store.allowAlways('t1', 'ann');
    // Settings from an older version (per-laptop account) have no account: they start fresh.
    expect(store.useAccount('u1')).toBe(true);
    expect(store.settings()).toMatchObject({ teamId: '', teamName: '', pastTeams: [], allowUntil: {}, accountUid: 'u1', displayName: 'boss' });
    store.useTeam('t2', 'Beta', 'boss');
    expect(store.useAccount('u1')).toBe(false);
    expect(store.settings().teamId).toBe('t2');
    expect(store.useAccount('u2')).toBe(true);
    expect(store.settings().teamId).toBe('');
  });
});

describe('where crewai signs in', async () => {
  const { authUrlOf } = await import('./signIn.js');
  it('uses the billing service, or the website when a build has none', () => {
    expect(authUrlOf({ billingUrl: 'https://billing.example', siteUrl: 'https://aimeet.dev' })).toBe('https://billing.example');
    expect(authUrlOf({ billingUrl: undefined, siteUrl: 'https://site.example' })).toBe('https://site.example');
    expect(authUrlOf({ billingUrl: '', siteUrl: undefined })).toBe('https://aimeet.dev');
  });
});
