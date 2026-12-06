// Signing crewai in through the browser (Google or GitHub on aimeet.dev), then staying signed in with a session.
//
// crewai makes a random verifier and sends only its SHA-256 (the challenge) to the website. After the person signs
// in there, the website gets a one-time code and hands it back: to a small listener on 127.0.0.1 on this computer,
// or the person types it. crewai trades the code plus the verifier for a session, so a code seen by anyone else is
// useless. The session is kept in ~/.crewai/session.json (owner-only) and traded for a Firebase sign-in at each start.
// The billing service is the other side: billing/src/auth.js.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { hostname, platform } from 'node:os';

export interface SavedSession {
  session: string;
  uid: string;
  email: string;
  name: string;
  savedAt: number;
}

export interface SignedIn {
  /** Firebase custom token: sign in with it once, right away (it expires within the hour). */
  token: string;
  uid: string;
  email: string;
  name: string;
}

export class SignInError extends Error {
  /** `signed-out`: the saved session no longer works, sign in again. `unavailable`: try again later. */
  constructor(readonly code: 'signed-out' | 'unavailable' | 'invalid' | 'cancelled', message: string) {
    super(message);
  }
}

type Fetch = typeof fetch;

const CODE = /^[A-Z0-9]{10}$/;
export const normalizeCode = (c: string): string => c.toUpperCase().replace(/[\s-]/g, '');
export const looksLikeCode = (c: string): boolean => CODE.test(normalizeCode(c));
export const challengeFor = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');

/** A short label for the session list, for example "crewai on Windows (DESKTOP-1)". No usernames or paths. */
export function deviceLabel(): string {
  const os = platform() === 'win32' ? 'Windows' : platform() === 'darwin' ? 'macOS' : 'Linux';
  const host = hostname().replace(/[^\w.-]/g, '').slice(0, 30);
  return `crewai on ${os}${host ? ` (${host})` : ''}`;
}

async function post(fetchImpl: Fetch, url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new SignInError('unavailable', "Can't reach aimeet.dev to sign in. Check your connection and try again.");
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

const text = (v: unknown, max = 200): string => (typeof v === 'string' ? v.slice(0, max) : '');

function signedIn(json: Record<string, unknown>): SignedIn {
  const token = text(json.token, 8192);
  const uid = text(json.uid, 128);
  if (!token || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new SignInError('unavailable', 'The sign-in service sent an answer crewai does not understand. Try again.');
  return { token, uid, email: text(json.email), name: text(json.name) };
}

/** Trades the saved session for a fresh sign-in. `signed-out` means the session was ended or expired. */
export async function refreshSignIn(authUrl: string, session: string, fetchImpl: Fetch = fetch): Promise<SignedIn> {
  const { status, json } = await post(fetchImpl, `${authUrl}/api/auth/cli/refresh`, { session });
  if (status === 401 || status === 403) throw new SignInError('signed-out', text(json.message) || 'You were signed out. Run crewai login.');
  if (status !== 200) throw new SignInError('unavailable', text(json.message) || 'Signing in did not work. Try again in a minute.');
  return signedIn(json);
}

/** Ends the session on the server. Failing to reach it is fine: the local file is removed either way. */
export async function endSession(authUrl: string, session: string, fetchImpl: Fetch = fetch): Promise<void> {
  await post(fetchImpl, `${authUrl}/api/auth/cli/logout`, { session }).catch(() => {});
}

export interface BrowserLoginOptions {
  /** The website, normally https://aimeet.dev */
  siteUrl: string;
  /** The billing and sign-in service. */
  authUrl: string;
  fetch?: Fetch;
  /** Shows a line to the person. */
  say: (line: string) => void;
  /**
   * Waits for the person to press Enter (returns '') or type the code from the website. Resolves null when
   * input ends (Ctrl+D, closed terminal). Called again after a wrong code.
   */
  ask: (prompt: string) => Promise<string | null>;
  /** Opens the sign-in page in the browser; false when it could not. */
  open: (url: string) => boolean;
  /** Listen on 127.0.0.1 for the website to hand the code back (default true). Off when signing in over SSH. */
  listen?: boolean;
  device?: string;
  /** Tests: fixed random bytes. */
  random?: (n: number) => Buffer;
}

export interface LoginResult extends SignedIn {
  session: string;
}

const DONE_PAGE = (ok: boolean) => `<!doctype html><meta charset="utf-8"><title>crewai</title>
<body style="font-family:system-ui,sans-serif;background:#07070b;color:#ededf3;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><h1 style="font-size:24px">${ok ? 'You are signed in to crewai' : 'This sign-in link is not for this crewai'}</h1>
<p style="color:#a1a1b5">${ok ? 'You can close this tab and go back to your terminal.' : 'Start again with crewai login.'}</p></div>`;

/** Listens on a random port of 127.0.0.1 for GET /callback?code=…&state=… with our state. `next()` waits for a code. */
function listenForCode(state: string): Promise<{ port: number; next: () => Promise<string>; close: () => void }> {
  return new Promise((resolve, reject) => {
    const queue: string[] = [];
    let waiting: ((code: string) => void) | null = null;
    const deliver = (code: string) => {
      if (waiting) {
        const w = waiting;
        waiting = null;
        w(code);
      } else queue.push(code);
    };
    const next = () => new Promise<string>((r) => {
      const c = queue.shift();
      if (c) r(c);
      else waiting = r;
    });
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
        return;
      }
      const got = url.searchParams.get('code') ?? '';
      const ok = url.searchParams.get('state') === state && looksLikeCode(got);
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(DONE_PAGE(ok));
      if (ok) deliver(normalizeCode(got));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('no port'));
      resolve({ port: addr.port, next, close: () => server.close() });
    });
  });
}

/**
 * The whole browser sign-in. Shows the link, opens it when the person presses Enter, and finishes when the website
 * hands the code back or the person types it.
 */
export async function browserLogin(o: BrowserLoginOptions): Promise<LoginResult> {
  const random = o.random ?? randomBytes;
  const fetchImpl = o.fetch ?? fetch;
  const verifier = random(32).toString('base64url');
  const state = random(18).toString('base64url');
  const listener = o.listen === false ? null : await listenForCode(state).catch(() => null);
  const q = new URLSearchParams({ challenge: challengeFor(verifier), ...(listener ? { port: String(listener.port), state } : {}) });
  const url = `${o.siteUrl}/login?${q}`;
  try {
    o.say('Sign in to crewai with your Google or GitHub account on aimeet.dev:');
    o.say(`  ${url}`);
    o.say('');
    let opened = false;
    let prompt = listener
      ? 'Press Enter to open it in your browser (or paste the code the page shows): '
      : 'Open the link in a browser, sign in, and paste the code it shows: ';
    // Kept across rounds so there is never more than one question waiting, and every code from the browser counts.
    let typed: Promise<{ typed: string | null }> | null = null;
    let back: Promise<{ code: string }> | null = null;
    for (;;) {
      // Whichever comes first: the browser handing the code back, or the person typing.
      typed ??= o.ask(prompt).then((t) => ({ typed: t }));
      back ??= listener ? listener.next().then((c) => ({ code: c })) : new Promise<never>(() => {});
      const first = await Promise.race([typed, back]);
      let code: string;
      if ('code' in first) {
        back = null;
        code = first.code;
      } else {
        typed = null;
        const input = first.typed;
        if (input === null) throw new SignInError('cancelled', 'Sign-in cancelled.');
        if (input.trim() === '') {
          if (!opened && o.open(url)) {
            opened = true;
            o.say('Opened your browser. Sign in there; crewai continues by itself.');
            prompt = 'Waiting for the browser… (or paste the code the page shows): ';
          } else if (!opened) {
            o.say("Couldn't open a browser. Open the link above yourself.");
            prompt = 'Paste the code the page shows: ';
          }
          continue;
        }
        if (!looksLikeCode(input)) {
          o.say('That is not a code. Codes have 10 letters and digits, like ABCDE-FGH23.');
          continue;
        }
        code = normalizeCode(input);
      }
      const { status, json } = await post(fetchImpl, `${o.authUrl}/api/auth/cli/token`, { code, verifier, device: o.device ?? deviceLabel() });
      if (status === 200) {
        const s = signedIn(json);
        const session = text(json.session, 200);
        if (!/^cs_[A-Za-z0-9_-]{43}$/.test(session)) throw new SignInError('unavailable', 'The sign-in service sent an answer crewai does not understand. Try again.');
        return { ...s, session };
      }
      if (status === 400) {
        // A spent or wrong code: the page must be loaded again for a new one.
        o.say(`${text(json.message) || 'That code did not work.'} Open the link again for a new code.`);
        opened = false;
        prompt = listener ? 'Press Enter to open the link again (or paste a new code): ' : 'Paste the new code: ';
        continue;
      }
      throw new SignInError(status === 403 ? 'signed-out' : 'unavailable', text(json.message) || 'Signing in did not work. Try again in a minute.');
    }
  } finally {
    listener?.close();
  }
}
