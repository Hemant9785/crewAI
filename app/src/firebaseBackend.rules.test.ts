import { randomBytes } from 'node:crypto';
import { collection, deleteField, doc, getDoc, getDocsFromServer, query, serverTimestamp, setDoc, updateDoc, where, type Firestore } from 'firebase/firestore';
import { afterAll, describe, expect, it } from 'vitest';
import type { Backend, BackendError } from './backend.js';
import { FirebaseBackend } from './firebaseBackend.js';
import { runContract } from './testing/contract.js';
import { runThreadContract } from './testing/threadContract.js';

// Runs the shared backend contract against the real Firestore rules in the emulator.
// Start with: npm run emulators
const opened: Backend[] = [];
afterAll(async () => {
  await Promise.all(opened.map((b) => b.close()));
});

const emulatorHarness = () => ({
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
    // A question written the way 0.5 writes it (no follow-up fields) is still accepted.
    const old = doc(col);
    expect(await denied(setDoc(old, base))).toBe('ok');
    const p = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'first' });
    // Not answered yet.
    expect(await denied(setDoc(doc(col), { ...base, parentId: p.id, conversationId: p.id, turn: 2 }))).toBe('denied');
    await ann.respondRequest(team.id, p.id, { status: 'answered', answer: 'a' });
    // Wrong conversation, skipped turn, or posing as the first turn of an existing conversation.
    expect(await denied(setDoc(doc(col), { ...base, parentId: p.id, conversationId: 'forged', turn: 2 }))).toBe('denied');
    expect(await denied(setDoc(doc(col), { ...base, parentId: p.id, conversationId: p.id, turn: 5 }))).toBe('denied');
    expect(await denied(setDoc(doc(col), { ...base, parentId: '', conversationId: p.id, turn: 1 }))).toBe('denied');
    const ok = doc(col);
    expect(await denied(setDoc(ok, { ...base, parentId: p.id, conversationId: p.id, turn: 2 }))).toBe('ok');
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
