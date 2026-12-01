// @ts-check
// Firebase Admin: verifies the app's sign-in tokens and writes billing records. The Admin SDK bypasses the security
// rules, which is why clients can read `billing/{teamId}` but never write it.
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

/** @param {import('firebase-admin/app').App} app @returns {import('./service.js').Store} */
export function firestoreStore(app) {
  const db = getFirestore(app);
  return {
    async team(teamId) {
      const s = await db.doc(`teams/${teamId}`).get();
      if (!s.exists) return null;
      const d = s.data() ?? {};
      return { open: !('closedAt' in d), memberCount: typeof d.memberCount === 'number' ? d.memberCount : 0 };
    },
    async member(teamId, uid) {
      const s = await db.doc(`teams/${teamId}/members/${uid}`).get();
      return s.exists ? { role: String(s.get('role') ?? '') } : null;
    },
    async billing(teamId) {
      const s = await db.doc(`billing/${teamId}`).get();
      return s.exists ? /** @type {import('./service.js').Billing} */ (s.data()) : null;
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
    async applyEvent(eventId, type, teamId, decide) {
      const evRef = db.doc(`billingEvents/${eventId}`);
      const billRef = db.doc(`billing/${teamId}`);
      return db.runTransaction(async (tx) => {
        const [ev, bill] = await Promise.all([tx.get(evRef), tx.get(billRef)]);
        if (ev.exists) return 'duplicate';
        const next = decide(bill.exists ? /** @type {import('./service.js').Billing} */ (bill.data()) : null);
        // Event ids only, no payloads or personal data.
        tx.create(evRef, { type, teamId, applied: !!next, at: FieldValue.serverTimestamp() });
        if (!next) return 'ignored';
        tx.set(billRef, { ...next, updatedAt: FieldValue.serverTimestamp() });
        return 'applied';
      });
    },
  };
}
