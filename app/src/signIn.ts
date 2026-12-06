// Connecting to the team service as the signed-in person: the saved browser sign-in (crewai login), refreshed at each
// start. With the local emulators (development and tests) a per-laptop account is used instead.
import type { LocalStore } from './config.js';
import { FirebaseBackend } from './firebaseBackend.js';
import { DEFAULT_SITE_URL, type FirebaseSettings } from './firebaseConfig.js';
import { browserLogin, endSession, refreshSignIn, SignInError, type BrowserLoginOptions, type SignedIn } from './login.js';
import { OpsError } from './ops.js';

/** How to talk to the person when signing in needs the browser. Absent for commands run by coding agents. */
export type Interactive = Pick<BrowserLoginOptions, 'say' | 'ask' | 'open' | 'listen'>;

export const NOT_SIGNED_IN = 'Not signed in. Run crewai login in a terminal (it opens aimeet.dev to sign in with Google or GitHub).';

/**
 * Where sign-in is answered: the billing service, or the website when a build has no billing address (aimeet.dev
 * forwards /api/auth/* to the same service), so a build is never left unable to sign in.
 */
export function authUrlOf(cfg: Pick<FirebaseSettings, 'billingUrl' | 'siteUrl'>): string {
  return cfg.billingUrl || cfg.siteUrl || DEFAULT_SITE_URL;
}

/** Runs the browser sign-in and saves the session. Ends a session this laptop had before. */
export async function login(cfg: FirebaseSettings, store: LocalStore, io: Interactive): Promise<SignedIn> {
  const authUrl = authUrlOf(cfg);
  const old = store.savedSignIn();
  const r = await browserLogin({ siteUrl: cfg.siteUrl ?? DEFAULT_SITE_URL, authUrl, fetch: cfg.fetch, ...io });
  store.saveSignIn({ session: r.session, uid: r.uid, email: r.email, name: r.name, savedAt: Date.now() });
  if (old && old.session !== r.session) await endSession(authUrl, old.session, cfg.fetch);
  return r;
}

/** Signs out on this laptop and ends the session on the server. Returns who was signed in, or null. */
export async function logout(cfg: FirebaseSettings | null, store: LocalStore): Promise<string | null> {
  const s = store.savedSignIn();
  if (!s) return null;
  if (cfg?.billingUrl) await endSession(cfg.billingUrl, s.session, cfg.fetch);
  store.clearSignIn();
  return s.email || s.name || 'your account';
}

/**
 * The backend, signed in. Without a saved sign-in (or when it was ended), `io` runs the browser sign-in; without
 * `io` this fails with `not-signed-in`, so commands run by coding agents never open a browser.
 */
export async function connectSignedIn(cfg: FirebaseSettings, store: LocalStore, io: Interactive | null = null): Promise<FirebaseBackend> {
  if (cfg.emulator) return FirebaseBackend.connect(cfg, store.identity());
  const authUrl = authUrlOf(cfg);
  let signed: SignedIn | null = null;
  const saved = store.savedSignIn();
  if (saved) {
    try {
      signed = await refreshSignIn(authUrl, saved.session, cfg.fetch);
    } catch (e) {
      if (!(e instanceof SignInError) || e.code !== 'signed-out') {
        throw new OpsError('offline', e instanceof Error ? e.message : 'Signing in did not work.');
      }
      store.clearSignIn();
      if (!io) throw new OpsError('not-signed-in', `${e.message} ${NOT_SIGNED_IN}`);
      io.say(e.message);
    }
  }
  if (!signed) {
    if (!io) throw new OpsError('not-signed-in', NOT_SIGNED_IN);
    try {
      signed = await login(cfg, store, io);
    } catch (e) {
      throw new OpsError(e instanceof SignInError && e.code === 'cancelled' ? 'not-signed-in' : 'offline', e instanceof Error ? e.message : 'Signing in did not work.');
    }
    io.say(`Signed in as ${signed.email || signed.name || signed.uid}.`);
  }
  const backend = await FirebaseBackend.connect(cfg, { customToken: signed.token });
  if (store.useAccount(backend.uid)) {
    io?.say('The teams saved on this laptop belonged to an earlier sign-in, so crewai starts fresh: create a team or join one with an invite code.');
  }
  return backend;
}
