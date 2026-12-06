// @ts-check
// Signing crewai in through the browser, like other command-line tools that use a website login.
//
// 1. crewai makes a random `verifier`, keeps it, and opens aimeet.dev/login?challenge=SHA256(verifier)&port=…
// 2. The person signs in on the website (Google or GitHub, Firebase Auth). The page calls `cliApprove` with their
//    ID token and the challenge, and gets a short one-time `code` (valid 5 minutes).
// 3. The page hands the code to crewai: through http://127.0.0.1:<port>/callback on the same computer, or the
//    person types it into crewai.
// 4. crewai calls `cliToken` with the code and the verifier. Only the program that made the challenge has the
//    verifier, so a code that was seen or stolen on the way is useless. It gets a long-lived `session`.
// 5. Each time crewai starts it calls `cliRefresh` with the session and gets a Firebase custom token for that person.
//
// Only hashes of codes and sessions are stored, so a copy of the database does not let anyone sign in.
import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from './service.js';

/**
 * @typedef {object} LoginRecord
 * @property {string} uid
 * @property {string} challenge
 * @property {number} expiresAt
 */
/**
 * @typedef {object} SessionRecord
 * @property {string} uid
 * @property {string} device  a label crewai sends, for example "crewai on Windows"
 * @property {number} createdAt
 * @property {number} lastUsedAt
 */
/**
 * @typedef {object} AuthStore
 * @property {(hash: string, r: LoginRecord) => Promise<void>} saveLogin
 * @property {(hash: string) => Promise<LoginRecord | null>} takeLogin  reads and deletes in one step (single use)
 * @property {(hash: string, r: SessionRecord) => Promise<void>} saveSession
 * @property {(hash: string) => Promise<SessionRecord | null>} session
 * @property {(hash: string, at: number) => Promise<void>} touchSession
 * @property {(hash: string) => Promise<void>} deleteSession
 * @property {(uid: string) => Promise<{ hash: string, rec: SessionRecord }[]>} sessionsOf  this person's sessions (at most 50)
 */
/**
 * @typedef {object} AuthDeps
 * @property {AuthStore} store
 * @property {(idToken: string) => Promise<string>} verifyToken  Firebase ID token → uid; throws when invalid
 * @property {(uid: string) => Promise<string>} mintToken  a Firebase custom token for this person
 * @property {(uid: string) => Promise<{ email: string, name: string, disabled: boolean } | null>} user
 * @property {() => number} [now]
 * @property {(n: number) => Buffer} [random]
 */

export const CODE_MS = 5 * 60_000;
/** A session not used for this long stops working; using it keeps it alive. */
export const SESSION_IDLE_MS = 90 * 86_400_000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'; // no 0/O, 1/I/L, U
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const SESSION = /^cs_[A-Za-z0-9_-]{43}$/;

export const sha256 = (/** @type {string} */ s) => createHash('sha256').update(s).digest('hex');
/** The PKCE S256 challenge for a verifier. */
export const challengeFor = (/** @type {string} */ verifier) => createHash('sha256').update(verifier).digest('base64url');
/** Codes are typed by hand sometimes: case, spaces and dashes do not matter. */
export const normalizeCode = (/** @type {unknown} */ c) => (typeof c === 'string' ? c.toUpperCase().replace(/[\s-]/g, '') : '');

/** @param {Request} req */
async function body(req) {
  const text = await req.text();
  if (text.length > 4000) throw new HttpError(413, 'too-large', 'Request too large.');
  try {
    const v = JSON.parse(text || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return /** @type {Record<string, unknown>} */ (v);
  } catch {
    throw new HttpError(400, 'bad-json', 'Send a JSON object.');
  }
}

/** @param {AuthDeps} d */
export function createAuthService(d) {
  const now = d.now ?? Date.now;
  const random = d.random ?? randomBytes;

  const newCode = () => [...random(10)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');

  /** @param {Request} req */
  async function webCaller(req) {
    const m = /^Bearer\s+(\S{20,4096})$/.exec(req.headers.get('authorization') ?? '');
    if (!m) throw new HttpError(401, 'signed-out', 'Sign in first.');
    try {
      return await d.verifyToken(m[1] ?? '');
    } catch {
      throw new HttpError(401, 'signed-out', 'Your sign-in expired. Sign in again.');
    }
  }

  /** @param {string} uid */
  async function activeUser(uid) {
    const u = await d.user(uid);
    if (!u || u.disabled) throw new HttpError(403, 'account-disabled', 'This account cannot sign in. Write to hemant@aimeet.dev.');
    return u;
  }

  /** @param {unknown} s */
  async function sessionOf(s) {
    if (typeof s !== 'string' || !SESSION.test(s)) throw new HttpError(401, 'signed-out', 'Sign in again with crewai login.');
    const hash = sha256(s);
    const rec = await d.store.session(hash);
    if (!rec) throw new HttpError(401, 'signed-out', 'You were signed out. Sign in again with crewai login.');
    if (now() - rec.lastUsedAt > SESSION_IDLE_MS) {
      await d.store.deleteSession(hash);
      throw new HttpError(401, 'signed-out', 'Your sign-in expired after 90 days without use. Sign in again with crewai login.');
    }
    return { hash, rec };
  }

  return {
    /** POST /api/auth/cli/approve { challenge } with the website's ID token → { code }. */
    async cliApprove(/** @type {Request} */ req) {
      const uid = await webCaller(req);
      const b = await body(req);
      if (typeof b.challenge !== 'string' || !CHALLENGE.test(b.challenge)) throw new HttpError(400, 'bad-challenge', 'Start again from crewai.');
      await activeUser(uid);
      const code = newCode();
      await d.store.saveLogin(sha256(code), { uid, challenge: b.challenge, expiresAt: now() + CODE_MS });
      return { code };
    },

    /** POST /api/auth/cli/token { code, verifier, device } → { session, token, uid, email, name }. */
    async cliToken(/** @type {Request} */ req) {
      const b = await body(req);
      const code = normalizeCode(b.code);
      if (!/^[A-Z0-9]{10}$/.test(code)) throw new HttpError(400, 'bad-code', 'That code is not right. Codes have 10 letters and digits.');
      if (typeof b.verifier !== 'string' || !VERIFIER.test(b.verifier)) throw new HttpError(400, 'bad-verifier', 'Start again with crewai login.');
      const login = await d.store.takeLogin(sha256(code));
      if (!login || login.expiresAt < now()) throw new HttpError(400, 'bad-code', 'That code is used up or expired. Start again with crewai login.');
      // The code is spent either way, so guessing verifiers against one code is not possible.
      if (challengeFor(b.verifier) !== login.challenge) throw new HttpError(400, 'bad-code', 'That code belongs to another sign-in. Start again with crewai login.');
      const u = await activeUser(login.uid);
      const session = `cs_${random(32).toString('base64url')}`;
      const device = typeof b.device === 'string' ? b.device.replace(/[^\w .()-]/g, '').slice(0, 64) : '';
      await d.store.saveSession(sha256(session), { uid: login.uid, device, createdAt: now(), lastUsedAt: now() });
      return { session, token: await d.mintToken(login.uid), uid: login.uid, email: u.email, name: u.name };
    },

    /** POST /api/auth/cli/refresh { session } → { token, uid, email, name }. */
    async cliRefresh(/** @type {Request} */ req) {
      const { hash, rec } = await sessionOf((await body(req)).session);
      let u;
      try {
        u = await activeUser(rec.uid);
      } catch (e) {
        await d.store.deleteSession(hash);
        throw e;
      }
      await d.store.touchSession(hash, now());
      return { token: await d.mintToken(rec.uid), uid: rec.uid, email: u.email, name: u.name };
    },

    /**
     * POST /api/auth/sessions (website, signed in) → the computers crewai is signed in on. The id is the stored hash:
     * enough to sign that computer out, useless for signing in.
     */
    async sessions(/** @type {Request} */ req) {
      const uid = await webCaller(req);
      await body(req);
      const list = await d.store.sessionsOf(uid);
      return {
        sessions: list
          .filter((s) => now() - s.rec.lastUsedAt <= SESSION_IDLE_MS)
          .sort((a, b) => b.rec.lastUsedAt - a.rec.lastUsedAt)
          .map((s) => ({ id: s.hash, device: s.rec.device || 'crewai', createdAt: s.rec.createdAt, lastUsedAt: s.rec.lastUsedAt })),
      };
    },

    /** POST /api/auth/sessions/revoke { id } (website, signed in) → signs crewai out on that computer. Only your own. */
    async revokeSession(/** @type {Request} */ req) {
      const uid = await webCaller(req);
      const id = (await body(req)).id;
      if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new HttpError(400, 'bad-id', 'Say which computer.');
      const rec = await d.store.session(id);
      if (!rec || rec.uid !== uid) throw new HttpError(404, 'not-found', 'That computer is already signed out.');
      await d.store.deleteSession(id);
      return { message: 'Signed out on that computer. crewai there asks to sign in again next time it starts.' };
    },

    /** POST /api/auth/cli/logout { session } → ends this session. Unknown sessions are fine (already signed out). */
    async cliLogout(/** @type {Request} */ req) {
      const s = (await body(req)).session;
      if (typeof s === 'string' && SESSION.test(s)) await d.store.deleteSession(sha256(s));
      return { message: 'Signed out.' };
    },
  };
}
