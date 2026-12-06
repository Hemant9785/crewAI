// @ts-check
// Firebase Admin: verifies the app's sign-in tokens and writes plans. The Admin SDK bypasses the security rules,
// which is why clients can read `billing/{teamId}` and their own `accounts/{uid}` but never write them.
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

/** @param {Record<string, string | undefined>} env */
export function adminApp(env = process.env) {
  const existing = getApps()[0];
  if (existing) return existing;
  const sa = env.FIREBASE_SERVICE_ACCOUNT;
  if (sa) return initializeApp({ credential: cert(JSON.parse(sa)) });
  // Emulators (FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST) need only a project id.
  if (env.FIREBASE_PROJECT_ID) return initializeApp({ projectId: env.FIREBASE_PROJECT_ID });
  throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
}

/** @param {import('firebase-admin/app').App} app */
export const tokenVerifier = (app) => async (/** @type {string} */ idToken) => (await getAuth(app).verifyIdToken(idToken)).uid;

/** @param {import('firebase-admin/app').App} app */
export const tokenMinter = (app) => (/** @type {string} */ uid) => getAuth(app).createCustomToken(uid);

/** @param {import('firebase-admin/app').App} app */
export const userLookup = (app) => async (/** @type {string} */ uid) => {
  try {
    const u = await getAuth(app).getUser(uid);
    return { email: u.email ?? '', name: u.displayName ?? '', disabled: u.disabled };
  } catch {
    return null;
  }
};

/**
 * Sign-in codes and crewai sessions, stored by hash only. No client can read or write these (Firestore rules deny
 * everything not listed), only this service.
 * @param {import('firebase-admin/app').App} app @returns {import('./auth.js').AuthStore}
 */
export function authStore(app) {
  const db = getFirestore(app);
  const login = (/** @type {string} */ h) => db.doc(`cliLogins/${h}`);
  const session = (/** @type {string} */ h) => db.doc(`cliSessions/${h}`);
  return {
    async saveLogin(h, r) {
      await login(h).create(r);
    },
    async takeLogin(h) {
      return db.runTransaction(async (tx) => {
        const s = await tx.get(login(h));
        if (!s.exists) return null;
        tx.delete(login(h));
        return /** @type {import('./auth.js').LoginRecord} */ (s.data());
      });
    },
    async saveSession(h, r) {
      await session(h).create(r);
    },
    async session(h) {
      const s = await session(h).get();
      return s.exists ? /** @type {import('./auth.js').SessionRecord} */ (s.data()) : null;
    },
    async touchSession(h, at) {
      await session(h).update({ lastUsedAt: at });
    },
    async deleteSession(h) {
      await session(h).delete();
    },
    async sessionsOf(uid) {
      const s = await db.collection('cliSessions').where('uid', '==', uid).limit(50).get();
      return s.docs.map((x) => ({ hash: x.id, rec: /** @type {import('./auth.js').SessionRecord} */ (x.data()) }));
    },
  };
}

/** @param {import('firebase-admin/app').App} app @returns {import('./service.js').Store} */
export function firestoreStore(app) {
  const db = getFirestore(app);
  return {
    async team(teamId) {
      const s = await db.doc(`teams/${teamId}`).get();
      if (!s.exists) return null;
      const d = s.data() ?? {};
      return { open: !('closedAt' in d), memberCount: typeof d.memberCount === 'number' ? d.memberCount : 0, name: typeof d.name === 'string' ? d.name : '' };
    },
    async usage(teamId, month) {
      const s = await db.doc(`teams/${teamId}/usage/${month}`).get();
      return s.exists ? Number(s.get('questions') ?? 0) : 0;
    },
    async ownedCount(uid) {
      const s = await db.doc(`owned/${uid}`).get();
      return s.exists ? Number(s.get('teams') ?? 0) : 0;
    },
    async myTeams(uid) {
      const s = await db.collection(`users/${uid}/teams`).orderBy('addedAt', 'desc').limit(50).get();
      return s.docs.map((x) => x.id);
    },
    async member(teamId, uid) {
      const s = await db.doc(`teams/${teamId}/members/${uid}`).get();
      return s.exists ? { role: String(s.get('role') ?? '') } : null;
    },
    async billing(teamId) {
      const s = await db.doc(`billing/${teamId}`).get();
      return s.exists ? /** @type {import('./service.js').Billing} */ (s.data()) : null;
    },
    async account(uid) {
      const s = await db.doc(`accounts/${uid}`).get();
      return s.exists ? /** @type {import('./service.js').Account} */ (s.data()) : null;
    },
    async throttle(uid, ms) {
      const ref = db.doc(`billingLimits/${uid}`);
      return db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        const last = s.exists ? Number(s.get('at') ?? 0) : 0;
        if (Date.now() - last < ms) return false;
        tx.set(ref, { at: Date.now() });
        return true;
      });
    },
    async transact({ uid, teams, eventId, type }, fn) {
      const accRef = db.doc(`accounts/${uid}`);
      const evRef = eventId ? db.doc(`billingEvents/${eventId}`) : null;
      return db.runTransaction(async (tx) => {
        const [acc, ev] = await Promise.all([tx.get(accRef), evRef ? tx.get(evRef) : Promise.resolve(null)]);
        if (ev?.exists) return 'duplicate';
        const account = acc.exists ? /** @type {import('./service.js').Account} */ (acc.data()) : null;
        const ids = [...new Set([...(account?.teams ?? []), ...teams])];
        const snaps = await Promise.all(ids.map((t) => tx.get(db.doc(`billing/${t}`))));
        /** @type {Record<string, import('./service.js').Billing | null>} */
        const billings = {};
        ids.forEach((t, i) => (billings[t] = snaps[i]?.exists ? /** @type {any} */ (snaps[i]?.data()) : null));
        const change = fn({ account, billings });
        // Event ids only, no payloads or personal data.
        if (evRef) tx.create(evRef, { type: type ?? '', uid, applied: !!change, at: FieldValue.serverTimestamp() });
        if (!change) return 'ignored';
        if (change.account) tx.set(accRef, { ...change.account, updatedAt: FieldValue.serverTimestamp() });
        for (const [t, b] of Object.entries(change.billings)) {
          if (b) tx.set(db.doc(`billing/${t}`), { ...b, updatedAt: FieldValue.serverTimestamp() });
          else tx.delete(db.doc(`billing/${t}`));
        }
        return 'applied';
      });
    },
  };
}
