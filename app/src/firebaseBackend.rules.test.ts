import { randomBytes } from 'node:crypto';
import { collection, deleteDoc, deleteField, doc, getDoc, getDocsFromServer, increment, query, serverTimestamp, setDoc, updateDoc, where, writeBatch, type Firestore } from 'firebase/firestore';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { afterAll, describe, expect, it } from 'vitest';
import { usageMonth, type Account, type Billing } from './types.js';
import type { Backend, BackendError } from './backend.js';
import { FirebaseBackend } from './firebaseBackend.js';
import { runContract } from './testing/contract.js';
import { runThreadContract } from './testing/threadContract.js';

// Runs the shared backend contract against the real Firestore rules in the emulator.
// Start with: npm run emulators
const opened: Backend[] = [];
let adminEnv: Promise<RulesTestEnvironment> | null = null;
afterAll(async () => {
  await Promise.all(opened.map((b) => b.close()));
  await (await adminEnv)?.cleanup();
});

/** Writes that only the billing service (Admin SDK) may make, with the rules switched off. */
function asAdmin(fn: (db: ReturnType<ReturnType<RulesTestEnvironment['unauthenticatedContext']>['firestore']>) => Promise<unknown>): Promise<void> {
  adminEnv ??= (() => {
    const [host, port] = (process.env.CREWAI_FIRESTORE_EMULATOR ?? '127.0.0.1:8080').split(':');
    return initializeTestEnvironment({ projectId: 'demo-crewai', firestore: { host: host!, port: Number(port) } });
  })();
  return adminEnv.then((env) => env.withSecurityRulesDisabled(async (ctx) => void (await fn(ctx.firestore()))));
}
const adminHooks = {
  setBilling: (teamId: string, b: Billing | null) => asAdmin((db) => (b ? db.doc(`billing/${teamId}`).set(b) : db.doc(`billing/${teamId}`).delete())),
  setUsage: (teamId: string, questions: number) =>
    asAdmin((db) => db.doc(`teams/${teamId}/usage/${usageMonth(Date.now())}`).set({ questions, lastRequest: 'seed' })),
  setAccount: (uid: string, a: Account | null) => asAdmin((db) => (a ? db.doc(`accounts/${uid}`).set(a) : db.doc(`accounts/${uid}`).delete())),
};

const emulatorHarness = () => ({
  ...adminHooks,
  user: async () => {
    const b = await FirebaseBackend.connect(
      {
        apiKey: 'demo-key',
        projectId: 'demo-crewai',
        emulator: {
          firestore: process.env.CREWAI_FIRESTORE_EMULATOR ?? '127.0.0.1:8080',
          auth: process.env.CREWAI_AUTH_EMULATOR ?? '127.0.0.1:9099',
        },
      },
      { email: `t-${randomBytes(6).toString('hex')}@crewai.invalid`, password: randomBytes(12).toString('hex') },
    );
    opened.push(b);
    return b;
  },
});

runContract('firebase emulator', emulatorHarness);
runThreadContract('firebase emulator', emulatorHarness);

// Rules that only Firestore enforces (the in-memory service has no raw document access).
describe('firestore rules: invites, names and server times', () => {
  const connect = async () => {
    const b = await FirebaseBackend.connect(
      {
        apiKey: 'demo-key',
        projectId: 'demo-crewai',
        emulator: {
          firestore: process.env.CREWAI_FIRESTORE_EMULATOR ?? '127.0.0.1:8080',
          auth: process.env.CREWAI_AUTH_EMULATOR ?? '127.0.0.1:9099',
        },
      },
      { email: `r-${randomBytes(6).toString('hex')}@crewai.invalid`, password: randomBytes(12).toString('hex') },
    );
    opened.push(b);
    return b;
  };
  const db = (b: Backend) => (b as unknown as { db: Firestore }).db;
  const denied = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => (String(e.code).includes('permission-denied') ? 'denied' : String(e.code)));

  it('refuses every server read and raw write once a team is closed', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const ann = await connect();
    await ann.joinTeam((await boss.createInvite(team.id)).code, 'Ann');
    await boss.sendBroadcast(team.id, 'secret');
    await boss.createTasks(team.id, [{ assigneeUid: ann.uid, assigneeName: 'Ann', text: 'one' }]);
    await boss.createThread(team.id, { kind: 'followup', title: 't', participants: [{ uid: ann.uid, name: 'Ann' }], text: 'hi' });
    await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q' });
    const teamDoc = (b: Backend) => doc(db(b), 'teams', team.id);
    // Not a member action, not a made-up time, not another field alongside it.
    expect(await denied(updateDoc(teamDoc(ann), { closedAt: serverTimestamp() }))).toBe('denied');
    expect(await denied(updateDoc(teamDoc(boss), { closedAt: 1 }))).toBe('denied');
    expect(await denied(updateDoc(teamDoc(boss), { closedAt: serverTimestamp(), ownerUid: ann.uid }))).toBe('denied');
    await boss.closeTeam(team.id);
    for (const who of [boss, ann]) {
      for (const name of ['members', 'names', 'broadcasts', 'tasks']) {
        expect(await denied(getDocsFromServer(collection(db(who), 'teams', team.id, name))), name).toBe('denied');
      }
      for (const [name, field] of [['threads', 'participants'], ['requests', 'askerUid']] as const) {
        const mine = field === 'participants' ? where(field, 'array-contains', who.uid) : where(field, '==', who.uid);
        expect(await denied(getDocsFromServer(query(collection(db(who), 'teams', team.id, name), mine))), name).toBe('denied');
      }
      expect(await denied(updateDoc(teamDoc(who), { closedAt: deleteField() }))).toBe('denied');
    }
  });

  it('blocks reading an invite without a join ticket for that code', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const inv = await boss.createInvite(team.id);
    const outsider = await connect();
    expect(await denied(getDoc(doc(db(outsider), 'invites', inv.code)))).toBe('denied');
  });

  it('allows one join try every two seconds per account', async () => {
    const boss = await connect();
    await boss.createTeam('Acme', 'Boss');
    const guesser = await connect();
    expect(await guesser.joinTeam('000001', 'Gus').catch((e: BackendError) => e.code)).toBe('not-found');
    expect(await guesser.joinTeam('000002', 'Gus').catch((e: BackendError) => e.message)).toContain('Too many tries');
  });

  it('blocks burning an invite without joining', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const inv = await boss.createInvite(team.id);
    const outsider = await connect();
    expect(await denied(updateDoc(doc(db(outsider), 'invites', inv.code), { used: true }))).toBe('denied');
    await (await connect()).joinTeam(inv.code, 'Ann');
  });

  it('blocks reserving a name without joining', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const outsider = await connect();
    expect(await denied(setDoc(doc(db(outsider), 'teams', team.id, 'names', 'bob'), { uid: outsider.uid, name: 'bob' }))).toBe('denied');
  });

  it('rejects client clocks for event times', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const ref = doc(collection(db(boss), 'teams', team.id, 'broadcasts'));
    expect(await denied(setDoc(ref, { fromUid: boss.uid, fromName: 'Boss', text: 'pinned', createdAt: Date.now() + 86_400_000 }))).toBe('denied');
  });

  it('checks follow-ups and answer details on the server, whatever the client sends', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const ann = await connect();
    await ann.joinTeam((await boss.createInvite(team.id)).code, 'Ann');
    const col = collection(db(boss), 'teams', team.id, 'requests');
    const base = {
      askerUid: boss.uid, askerName: 'Boss', targetUid: ann.uid, targetName: 'Ann', question: 'q', status: 'pending',
      answer: '', agent: '', error: '', movedFrom: [], createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    };
    // Every new question also counts toward the month (see the plan tests below).
    const ask = (ref: ReturnType<typeof doc>, data: Record<string, unknown>) => {
      const b = writeBatch(db(boss));
      b.set(ref, data);
      b.set(doc(db(boss), 'teams', team.id, 'usage', usageMonth(boss.serverNow())), { questions: increment(1), lastRequest: ref.id }, { merge: true });
      return b.commit();
    };
    // A question without follow-up fields (as 0.5 wrote them) is still accepted.
    const old = doc(col);
    expect(await denied(ask(old, base))).toBe('ok');
    const p = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'first' });
    // Not answered yet.
    expect(await denied(ask(doc(col), { ...base, parentId: p.id, conversationId: p.id, turn: 2 }))).toBe('denied');
    await ann.respondRequest(team.id, p.id, { status: 'answered', answer: 'a' });
    // Wrong conversation, skipped turn, or posing as the first turn of an existing conversation.
    expect(await denied(ask(doc(col), { ...base, parentId: p.id, conversationId: 'forged', turn: 2 }))).toBe('denied');
    expect(await denied(ask(doc(col), { ...base, parentId: p.id, conversationId: p.id, turn: 5 }))).toBe('denied');
    expect(await denied(ask(doc(col), { ...base, parentId: '', conversationId: p.id, turn: 1 }))).toBe('denied');
    const ok = doc(col);
    expect(await denied(ask(ok, { ...base, parentId: p.id, conversationId: p.id, turn: 2 }))).toBe('ok');
    // A follow-up cannot be moved to someone else.
    expect(await denied(updateDoc(ok, { targetUid: boss.uid, targetName: 'Boss', movedFrom: [ann.uid], updatedAt: serverTimestamp() }))).toBe('denied');
    // Details: only known keys and bounded lists, written only by the target.
    const details = { sources: [], confidence: 'high', notFound: [], followUps: [], refusals: [], repo: null };
    expect(await denied(updateDoc(doc(db(ann), 'teams', team.id, 'requests', ok.id), { status: 'answered', answer: 'x', details: { ...details, extra: 'x' }, updatedAt: serverTimestamp() }))).toBe('denied');
    expect(await denied(updateDoc(doc(db(ann), 'teams', team.id, 'requests', ok.id), { status: 'answered', answer: 'x', details: { ...details, confidence: 'certain' }, updatedAt: serverTimestamp() }))).toBe('denied');
    expect(await denied(updateDoc(doc(db(ann), 'teams', team.id, 'requests', ok.id), { status: 'answered', answer: 'x', details, updatedAt: serverTimestamp() }))).toBe('ok');
  });

  it('reissues a code once it has been used', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const inv = await boss.createInvite(team.id);
    await (await connect()).joinTeam(inv.code, 'Ann');
    await setDoc(doc(db(boss), 'invites', inv.code), { teamId: team.id, createdBy: boss.uid, expiresAt: boss.serverNow() + 60_000, used: false });
    await (await connect()).joinTeam(inv.code, 'Bob');
  });
});

// Plans: only the billing service writes them, and seat and question counts move only with real joins, removals
// and questions.
describe('firestore rules: plans, seats and question counts', () => {
  const connect = () => emulatorHarness().user();
  const db = (b: Backend) => (b as unknown as { db: Firestore }).db;
  const denied = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => (String(e.code).includes('permission-denied') ? 'denied' : String(e.code)));
  const paid: Billing = { plan: 'pro', status: 'active', seats: 50, interval: 'month', currentPeriodEnd: 0, cancelAtPeriodEnd: false, provider: 'paddle', ownerUid: 'someone' };

  it('lets members read the plan and nobody write it', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const outsider = await connect();
    const ref = (b: Backend) => doc(db(b), 'billing', team.id);
    expect(await denied(setDoc(ref(boss), paid))).toBe('denied');
    await adminHooks.setBilling(team.id, paid);
    expect(await denied(getDoc(ref(boss)))).toBe('ok');
    expect(await denied(updateDoc(ref(boss), { seats: 500 }))).toBe('denied');
    expect(await denied(getDoc(ref(outsider)))).toBe('denied');
    expect(await denied(setDoc(doc(db(boss), 'billingEvents', 'evt_1'), { type: 'x' }))).toBe('denied');
  });

  it('keeps browser sign-in codes and crewai sessions away from every client', async () => {
    const boss = await connect();
    for (const coll of ['cliLogins', 'cliSessions']) {
      expect(await denied(getDoc(doc(db(boss), coll, 'a'.repeat(64))))).toBe('denied');
      expect(await denied(setDoc(doc(db(boss), coll, 'a'.repeat(64)), { uid: boss.uid, challenge: 'x', expiresAt: 9e15, lastUsedAt: 9e15 }))).toBe('denied');
    }
  });

  it('moves the owned-team count only with a real team creation or closing', async () => {
    const boss = await connect();
    const ann = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const owned = (b: Backend) => doc(db(b), 'owned', b.uid);
    expect((await getDoc(owned(boss))).data()).toMatchObject({ teams: 1, lastTeam: team.id });
    // Lowering it without closing a team, or raising it without creating one, is refused.
    expect(await denied(setDoc(owned(boss), { teams: 0, lastClosed: team.id }, { merge: true }))).toBe('denied');
    expect(await denied(setDoc(owned(boss), { teams: 2, lastTeam: team.id }, { merge: true }))).toBe('denied');
    // Creating a team without counting it, or counting it as someone else's, is refused.
    const raw = doc(collection(db(boss), 'teams'));
    expect(await denied(setDoc(raw, { name: 'Sneaky', ownerUid: boss.uid, createdAt: Date.now(), taskSeq: 0, memberCount: 1 }))).toBe('denied');
    const b2 = writeBatch(db(ann));
    const raw2 = doc(collection(db(ann), 'teams'));
    b2.set(raw2, { name: 'Mine', ownerUid: ann.uid, createdAt: Date.now(), taskSeq: 0, memberCount: 1 });
    b2.set(doc(db(ann), 'owned', boss.uid), { teams: 2, lastTeam: raw2.id });
    expect(await denied(b2.commit())).toBe('denied');
    // Others cannot read your count.
    expect(await denied(getDoc(doc(db(ann), 'owned', boss.uid)))).toBe('denied');
    // Closing frees the place.
    await boss.closeTeam(team.id);
    expect((await getDoc(owned(boss))).data()).toMatchObject({ teams: 0, lastClosed: team.id });
  });

  it('lets people read only their own plan and nobody write one', async () => {
    const boss = await connect();
    const ann = await connect();
    const acc = { plan: 'pro', status: 'active', teamsLimit: 5, membersPerTeam: 10, teams: [], currentPeriodEnd: 0, cancelAtPeriodEnd: false, trialEnd: 0, provider: 'paddle' };
    expect(await denied(setDoc(doc(db(boss), 'accounts', boss.uid), acc))).toBe('denied');
    await adminHooks.setAccount(boss.uid, acc as Account);
    expect(await denied(getDoc(doc(db(boss), 'accounts', boss.uid)))).toBe('ok');
    expect(await denied(updateDoc(doc(db(boss), 'accounts', boss.uid), { teamsLimit: 99 }))).toBe('denied');
    expect(await denied(getDoc(doc(db(ann), 'accounts', boss.uid)))).toBe('denied');
  });

  it('moves the member count only with a real join or removal', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const ann = await connect();
    await ann.joinTeam((await boss.createInvite(team.id)).code, 'Ann');
    const teamDoc = (b: Backend) => doc(db(b), 'teams', team.id);
    expect((await getDoc(teamDoc(boss))).get('memberCount')).toBe(2);
    // Nobody can just make room, or take a seat without joining.
    expect(await denied(updateDoc(teamDoc(ann), { memberCount: 1 }))).toBe('denied');
    expect(await denied(updateDoc(teamDoc(boss), { memberCount: 1, lastRemoved: ann.uid, lastRemovedAt: serverTimestamp() }))).toBe('denied');
    expect(await denied(updateDoc(teamDoc(ann), { memberCount: increment(1) }))).toBe('denied');
    expect(await denied(updateDoc(teamDoc(boss), { memberCount: 5 }))).toBe('denied');
    // Removing someone without freeing the seat (how 0.5 did it) is refused, so counts never drift.
    const b = writeBatch(db(boss));
    b.delete(doc(db(boss), 'teams', team.id, 'members', ann.uid));
    b.delete(doc(db(boss), 'teams', team.id, 'names', 'ann'));
    expect(await denied(b.commit())).toBe('denied');
    // A new team starts with exactly its owner.
    expect(await denied(setDoc(doc(collection(db(boss), 'teams')), { name: 'X', ownerUid: boss.uid, createdAt: 1, taskSeq: 0, memberCount: 0 }))).toBe('denied');
  });

  it('refuses a join that does not take a seat (as 0.5 joined)', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const inv = await boss.createInvite(team.id);
    const ann = await connect();
    await setDoc(doc(db(ann), 'joinTickets', ann.uid), { code: inv.code, at: serverTimestamp() });
    const b = writeBatch(db(ann));
    b.update(doc(db(ann), 'invites', inv.code), { used: true });
    b.set(doc(db(ann), 'teams', team.id, 'names', 'ann'), { uid: ann.uid, name: 'Ann' });
    b.set(doc(db(ann), 'teams', team.id, 'members', ann.uid), { name: 'Ann', role: 'member', lastSeen: serverTimestamp(), agent: null, project: '', joinedAt: serverTimestamp(), inviteCode: inv.code });
    expect(await denied(b.commit())).toBe('denied');
  });

  it('counts every question and never lets the count be lowered or skipped', async () => {
    const boss = await connect();
    const team = await boss.createTeam('Acme', 'Boss');
    const ann = await connect();
    await ann.joinTeam((await boss.createInvite(team.id)).code, 'Ann');
    const usage = doc(db(boss), 'teams', team.id, 'usage', usageMonth(boss.serverNow()));
    await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'one' });
    expect((await getDoc(usage)).get('questions')).toBe(1);
    expect(await denied(setDoc(usage, { questions: 0, lastRequest: 'x' }))).toBe('denied');
    expect(await denied(updateDoc(usage, { questions: 2 }))).toBe('denied');
    // A question without its count (how 0.5 asked) is refused.
    const base = {
      askerUid: boss.uid, askerName: 'Boss', targetUid: ann.uid, targetName: 'Ann', question: 'q', status: 'pending',
      answer: '', agent: '', error: '', movedFrom: [], createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    };
    expect(await denied(setDoc(doc(collection(db(boss), 'teams', team.id, 'requests')), base))).toBe('denied');
    // Last month's count cannot be written to make room.
    expect(await denied(setDoc(doc(db(boss), 'teams', team.id, 'usage', '2020-1'), { questions: 1, lastRequest: 'x' }))).toBe('denied');
  });
});

describe('billing service calls', () => {
  const settings = (fetchImpl: typeof fetch, billingUrl?: string) => ({
    apiKey: 'demo-key', projectId: 'demo-crewai', billingUrl, fetch: fetchImpl,
    emulator: {
      firestore: process.env.CREWAI_FIRESTORE_EMULATOR ?? '127.0.0.1:8080',
      auth: process.env.CREWAI_AUTH_EMULATOR ?? '127.0.0.1:9099',
    },
  });
  const signIn = async (fetchImpl: typeof fetch, billingUrl?: string) => {
    const b = await FirebaseBackend.connect(settings(fetchImpl, billingUrl), { email: `p-${randomBytes(6).toString('hex')}@crewai.invalid`, password: randomBytes(12).toString('hex') });
    opened.push(b);
    return b;
  };
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: BackendError) => e.code);

  it('sends the sign-in token and the request, passes on only https links, and maps refusals', async () => {
    const seen: { url: string; auth: string; body: unknown }[] = [];
    let reply: { status: number; body: unknown } = { status: 200, body: { url: 'https://pay.example.test/?_ptxn=txn_1' } };
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: String((init.headers as Record<string, string>).authorization), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }) as unknown as typeof fetch;
    const boss = await signIn(fake, 'https://billing.example.test');
    const team = await boss.createTeam('Acme', 'Boss');
    // Starting a plan happens on the website, signed in there: crewai only builds the link, without a request.
    expect(await boss.billing(team.id, { kind: 'upgrade', plan: 'pro' })).toEqual({ url: `https://aimeet.dev/checkout?plan=pro&team=${team.id}`, message: 'Checkout page ready.' });
    expect(seen).toEqual([]);
    reply = { status: 200, body: { url: 'javascript:alert(1)', message: 'x' } };
    expect((await boss.billing(team.id, { kind: 'manage' })).url).toBeUndefined();
    expect(seen[0]!.auth).toMatch(/^Bearer \S{20,}/);
    expect(seen[0]!.url).toBe('https://billing.example.test/api/billing/portal');
    reply = { status: 403, body: { error: 'not-manager', message: 'Only a manager can put a team on a plan.' } };
    expect(await code(boss.billing(team.id, { kind: 'add' }))).toBe('permission-denied');
    expect(seen[1]).toMatchObject({ url: 'https://billing.example.test/api/billing/add', body: { teamId: team.id } });
    reply = { status: 200, body: { message: 'Switching.' } };
    expect(await boss.billing(team.id, { kind: 'change', plan: 'starter' })).toEqual({ url: undefined, message: 'Switching.' });
    expect(seen[2]).toMatchObject({ url: 'https://billing.example.test/api/billing/change', body: { teamId: team.id, plan: 'starter' } });
    reply = { status: 404, body: { message: 'This team is not on your plan.' } };
    expect(await code(boss.billing(team.id, { kind: 'remove' }))).toBe('not-found');
    reply = { status: 409, body: {} };
    expect(await code(boss.billing(team.id, { kind: 'manage' }))).toBe('conflict');
    const offline = await signIn((async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch, 'https://billing.example.test');
    expect(await code(offline.billing(team.id, { kind: 'manage' }))).toBe('unavailable');
    const noService = await signIn(fake);
    expect(await code(noService.billing(team.id, { kind: 'manage' }))).toBe('unavailable');
  });

  it('signs in with a custom token from the browser sign-in (the emulator accepts unsigned tokens)', async () => {
    const uid = `web-${randomBytes(6).toString('hex')}`;
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const token = `${part({ alg: 'none', typ: 'JWT' })}.${part({
      iss: 'svc@demo-crewai.iam.gserviceaccount.com', sub: 'svc@demo-crewai.iam.gserviceaccount.com', uid, iat: now, exp: now + 3600,
      aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    })}.`;
    const b = await FirebaseBackend.connect(settings(fetch), { customToken: token });
    opened.push(b);
    expect(b.uid).toBe(uid);
    const team = await b.createTeam('Web', 'Web');
    expect((await b.listMyTeams()).map((t) => t.team.id)).toContain(team.id);
    await expect(FirebaseBackend.connect(settings(fetch), { customToken: 'not-a-token' })).rejects.toMatchObject({ code: 'permission-denied' });
  });
});
