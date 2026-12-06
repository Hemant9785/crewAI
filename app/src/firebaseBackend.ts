import { randomInt } from 'node:crypto';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  type Auth,
} from 'firebase/auth';
import {
  collection,
  connectFirestoreEmulator,
  doc,
  deleteDoc,
  getDoc,
  getDocs,
  getFirestore,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  terminate,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type DocumentSnapshot,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
  type Timestamp,
} from 'firebase/firestore';
import { boundDetails } from './answerDetails.js';
import { BackendError, type Backend, type Unsubscribe } from './backend.js';
import { parsePrUrl } from './pr.js';
import { ownedTeamsMessage, questionsUsedMessage, seatsFullMessage } from './plans.js';
import { THREAD_LIMITS, type Thread, type ThreadKind, type ThreadMessage, type ThreadStatus, type Verdict } from './types.js';
import type { Identity } from './config.js';
import { DEFAULT_SITE_URL, type FirebaseSettings } from './firebaseConfig.js';

/** How to sign in: a custom token from `crewai login`, or (emulators only) a per-laptop email and password. */
export type SignInWith = { customToken: string } | Identity;
import {
  conversationOf,
  INVITE_TTL_MS,
  LIMITS,
  type AnswerDetails,
  type Account,
  type Billing,
  type BillingAction,
  type PlanInfo,
  memberLimit,
  ownedTeamLimit,
  questionLimit,
  usageMonth,
  validName,
  type Broadcast,
  type Invite,
  type Member,
  type MyTeam,
  type PresenceInfo,
  type ReadRequest,
  type Task,
  type TaskStatus,
  type Team,
} from './types.js';

// Pending server times read as null and are filled with the estimated server clock, never the
// laptop's own clock (which may be off).
const SNAP = { serverTimestamps: 'none' } as const;
const REQUEST_LIMIT = 200;

function toMs(v: unknown, fallback: number): number {
  if (typeof v === 'number') return v;
  if (v && typeof (v as Timestamp).toMillis === 'function') return (v as Timestamp).toMillis();
  return fallback;
}

function mapError(e: unknown): BackendError {
  if (e instanceof BackendError) return e;
  const code = String((e as { code?: string }).code ?? '');
  if (code.includes('permission-denied')) return new BackendError('permission-denied', "You don't have access to that.");
  if (code.includes('configuration-not-found')) {
    return new BackendError('unavailable', 'Sign-in is not set up in the Firebase project. Enable Authentication > Email/Password in the console.');
  }
  if (code.includes('not-found')) return new BackendError('not-found', 'Not found.');
  if (code.includes('unavailable') || code.includes('network-request-failed') || code.includes('deadline')) {
    return new BackendError('unavailable', "Can't reach the team service. Check your connection.");
  }
  if (code.includes('operation-not-allowed')) {
    return new BackendError('unavailable', 'Email/Password sign-in is not enabled in the Firebase project.');
  }
  if (code.includes('aborted') || code.includes('failed-precondition') || code.includes('already-exists')) {
    return new BackendError('conflict', 'That changed while you were working. Try again.');
  }
  return new BackendError('unavailable', 'Something went wrong talking to the team service.');
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw mapError(e);
  }
}

const toMember = (d: QueryDocumentSnapshot | DocumentSnapshot, now: number): Member => {
  const x = d.data(SNAP) as DocumentData;
  return {
    uid: d.id, name: x.name, role: x.role, lastSeen: toMs(x.lastSeen, now),
    agent: x.agent ?? null, project: x.project ?? '', joinedAt: toMs(x.joinedAt, now),
  };
};
const toBroadcast = (d: QueryDocumentSnapshot, now: number): Broadcast => {
  const x = d.data(SNAP);
  return { id: d.id, fromUid: x.fromUid, fromName: x.fromName, text: x.text, createdAt: toMs(x.createdAt, now) };
};
const toTask = (d: QueryDocumentSnapshot, now: number): Task => {
  const x = d.data(SNAP);
  return {
    id: d.id, num: x.num, assigneeUid: x.assigneeUid, assigneeName: x.assigneeName,
    assignerUid: x.assignerUid, assignerName: x.assignerName, text: x.text, status: x.status,
    note: x.note ?? '', createdAt: toMs(x.createdAt, now), updatedAt: toMs(x.updatedAt, now),
  };
};
const toRequest = (d: QueryDocumentSnapshot | DocumentSnapshot, now: number): ReadRequest => {
  const x = d.data(SNAP) as DocumentData;
  return {
    id: d.id, askerUid: x.askerUid, askerName: x.askerName, targetUid: x.targetUid, targetName: x.targetName,
    question: x.question, status: x.status, answer: x.answer ?? '', agent: x.agent ?? '', error: x.error ?? '',
    movedFrom: x.movedFrom ?? [], createdAt: toMs(x.createdAt, now), updatedAt: toMs(x.updatedAt, now),
    // Questions from versions before follow-ups have none of these fields.
    parentId: x.parentId ?? '', conversationId: x.conversationId ?? '', turn: typeof x.turn === 'number' ? x.turn : 1,
    details: x.details ? boundDetails(x.details) : null,
  };
};

const lower = (n: string) => n.toLowerCase();

const PLANS = ['free', 'starter', 'pro', 'enterprise', 'team', 'business'];
const STATUSES = ['active', 'trialing', 'past_due', 'paused', 'canceled'];
const toBilling = (d: DocumentSnapshot): Billing | null => {
  if (!d.exists()) return null;
  const x = d.data() as DocumentData;
  return {
    plan: PLANS.includes(x.plan) ? x.plan : 'free',
    status: STATUSES.includes(x.status) ? x.status : 'canceled',
    seats: typeof x.seats === 'number' ? x.seats : 0,
    interval: x.interval === 'month' || x.interval === 'year' ? x.interval : '',
    currentPeriodEnd: toMs(x.currentPeriodEnd, 0),
    cancelAtPeriodEnd: x.cancelAtPeriodEnd === true,
    provider: ['paddle', 'razorpay', 'invoice'].includes(x.provider) ? x.provider : '',
    ownerUid: typeof x.ownerUid === 'string' ? x.ownerUid : '',
  };
};
const toAccount = (d: DocumentSnapshot): Account | null => {
  if (!d.exists()) return null;
  const x = d.data() as DocumentData;
  if (!['starter', 'pro', 'enterprise'].includes(x.plan)) return null;
  return {
    plan: x.plan,
    status: STATUSES.includes(x.status) ? x.status : 'canceled',
    teamsLimit: typeof x.teamsLimit === 'number' ? x.teamsLimit : 0,
    membersPerTeam: typeof x.membersPerTeam === 'number' ? x.membersPerTeam : 0,
    teams: Array.isArray(x.teams) ? x.teams.filter((t: unknown) => typeof t === 'string').slice(0, 100) : [],
    currentPeriodEnd: toMs(x.currentPeriodEnd, 0),
    cancelAtPeriodEnd: x.cancelAtPeriodEnd === true,
    trialEnd: toMs(x.trialEnd, 0),
    provider: x.provider === 'paddle' || x.provider === 'invoice' ? x.provider : '',
  };
};
const BILLING_PATH: Record<BillingAction['kind'], string> = { upgrade: 'checkout', add: 'add', remove: 'remove', change: 'change', manage: 'portal' };

const toTeam = (d: DocumentSnapshot, now: number): Team => {
  const x = d.data(SNAP) as DocumentData;
  const team: Team = { id: d.id, name: x.name, ownerUid: x.ownerUid, createdAt: toMs(x.createdAt, now) };
  return 'closedAt' in x ? { ...team, closedAt: toMs(x.closedAt, now) } : team;
};

const toThread = (d: QueryDocumentSnapshot | DocumentSnapshot, now: number): Thread => {
  const x = d.data(SNAP) as DocumentData;
  return {
    id: d.id, kind: x.kind, taskId: x.taskId ?? '', taskNum: x.taskNum ?? 0, title: x.title, prUrl: x.prUrl ?? '',
    createdByUid: x.createdByUid, createdByName: x.createdByName,
    participants: x.participants ?? [], participantNames: x.participantNames ?? [], status: x.status,
    lastText: x.lastText ?? '', lastFromUid: x.lastFromUid ?? '', lastFromName: x.lastFromName ?? '', lastVerdict: x.lastVerdict ?? '',
    createdAt: toMs(x.createdAt, now), updatedAt: toMs(x.updatedAt, now),
  };
};
const toThreadMessage = (d: QueryDocumentSnapshot, now: number): ThreadMessage => {
  const x = d.data(SNAP);
  return { id: d.id, fromUid: x.fromUid, fromName: x.fromName, text: x.text, verdict: x.verdict ?? '', createdAt: toMs(x.createdAt, now) };
};

export class FirebaseBackend implements Backend {
  onError?: (e: BackendError) => void;
  private constructor(
    private app: FirebaseApp,
    private db: Firestore,
    public readonly uid: string,
    /** Server clock minus local clock, from the sign-in token's issue time. */
    private clockOffset = 0,
    private auth: Auth | null = null,
    /** The billing service (https), or '' when this build has none. */
    private billingUrl = '',
    private fetchImpl: typeof fetch = fetch,
    /** The website, where people sign in and pay. */
    private siteUrl = DEFAULT_SITE_URL,
  ) {}

  serverNow(): number {
    return Date.now() + this.clockOffset;
  }

  /**
   * Signs in: with a custom token from the browser sign-in (`crewai login`), or, against the local emulators only,
   * with a per-laptop email and password account (created on first use).
   */
  static async connect(cfg: FirebaseSettings, signIn: SignInWith, appName = `crewai-${Date.now()}-${Math.random()}`): Promise<FirebaseBackend> {
    const app = initializeApp(
      { apiKey: cfg.apiKey, authDomain: cfg.authDomain, projectId: cfg.projectId, appId: cfg.appId },
      appName,
    );
    const auth: Auth = getAuth(app);
    const db = getFirestore(app);
    if (cfg.emulator) {
      const [h, p] = cfg.emulator.firestore.split(':');
      connectFirestoreEmulator(db, h!, Number(p));
      connectAuthEmulator(auth, `http://${cfg.emulator.auth}`, { disableWarnings: true });
    }
    try {
      let uid = '';
      if ('customToken' in signIn) {
        try {
          uid = (await signInWithCustomToken(auth, signIn.customToken)).user.uid;
        } catch (e) {
          const code = String((e as { code?: string }).code ?? '');
          if (/network/.test(code)) throw new BackendError('unavailable', "Can't reach the team service. Check your connection.");
          throw new BackendError('permission-denied', 'Signing in did not work. Run crewai login again.');
        }
      } else {
        if (!cfg.emulator) throw new BackendError('permission-denied', 'Sign in with crewai login.');
        const identity = signIn;
        try {
          uid = (await signInWithEmailAndPassword(auth, identity.email, identity.password)).user.uid;
        } catch (e) {
          const code = String((e as { code?: string }).code ?? '');
          if (!/user-not-found|invalid-credential|invalid-login-credentials/.test(code)) throw e;
          try {
            uid = (await createUserWithEmailAndPassword(auth, identity.email, identity.password)).user.uid;
          } catch (e2) {
            if (String((e2 as { code?: string }).code ?? '').includes('email-already-in-use')) {
              throw new BackendError('permission-denied', "This device's saved sign-in no longer works.");
            }
            throw e2;
          }
        }
      }
      // The ID token was just issued by the server; its issue time tells how far this laptop's
      // clock is off. It is truncated to whole seconds, which errs on the side of showing an event.
      let offset = 0;
      try {
        const issued = Date.parse((await auth.currentUser!.getIdTokenResult()).issuedAtTime);
        if (Number.isFinite(issued)) offset = issued - Date.now();
      } catch {
        /* keep the local clock */
      }
      return new FirebaseBackend(app, db, uid, offset, auth, cfg.billingUrl ?? '', cfg.fetch ?? fetch, cfg.siteUrl ?? DEFAULT_SITE_URL);
    } catch (e) {
      await terminate(db).catch(() => {});
      await deleteApp(app).catch(() => {});
      throw mapError(e);
    }
  }

  private teamRef = (teamId: string) => doc(this.db, 'teams', teamId);
  /** My own list of teams. Only a hint: membership documents decide access, so listMyTeams checks each one. */
  private myTeamRef = (teamId: string) => doc(this.db, 'users', this.uid, 'teams', teamId);
  private memberRef = (teamId: string, uid = this.uid) => doc(this.db, 'teams', teamId, 'members', uid);
  private ownedRef = () => doc(this.db, 'owned', this.uid);
  private async myName(teamId: string): Promise<string> {
    const s = await getDoc(this.memberRef(teamId));
    if (!s.exists()) throw new BackendError('permission-denied', 'You are not in this team.');
    return (s.data() as DocumentData).name as string;
  }

  async createTeam(teamName: string, displayName: string): Promise<Team> {
    const name = teamName.trim();
    const me = displayName.trim();
    if (!name || name.length > LIMITS.name) throw new BackendError('invalid', 'Give the team a short name.');
    if (!validName(me)) throw new BackendError('invalid', 'Your name can use letters, numbers, dots, dashes and underscores (no spaces).');
    return guard(async () => {
      const [owned, account] = await Promise.all([
        getDoc(this.ownedRef()),
        getDoc(doc(this.db, 'accounts', this.uid)).catch(() => null),
      ]);
      const count = owned.exists() ? Number((owned.data() as DocumentData).teams ?? 0) : 0;
      const limit = ownedTeamLimit(account ? toAccount(account) : null);
      if (count >= limit) throw new BackendError('limit', ownedTeamsMessage(count, limit));
      const ref = doc(collection(this.db, 'teams'));
      const now = this.serverNow();
      const b = writeBatch(this.db);
      b.set(ref, { name, ownerUid: this.uid, createdAt: now, taskSeq: 0, memberCount: 1 });
      b.set(this.ownedRef(), { teams: count + 1, lastTeam: ref.id }, { merge: true });
      b.set(doc(this.db, 'teams', ref.id, 'names', lower(me)), { uid: this.uid, name: me });
      b.set(this.memberRef(ref.id), {
        name: me, role: 'manager', lastSeen: serverTimestamp(), agent: null, project: '', joinedAt: serverTimestamp(),
      });
      b.set(this.myTeamRef(ref.id), { addedAt: serverTimestamp() });
      await b.commit();
      return { id: ref.id, name, ownerUid: this.uid, createdAt: now };
    });
  }

  async createInvite(teamId: string): Promise<Invite> {
    return guard(async () => {
      // The rules refuse the join itself when the team is full; this says so before anyone shares a code.
      const [team, billing] = await Promise.all([getDoc(this.teamRef(teamId)), getDoc(this.billingRef(teamId))]);
      if (team.exists()) {
        const b = toBilling(billing);
        const count = (team.data() as DocumentData).memberCount;
        if (typeof count === 'number' && count >= memberLimit(b)) {
          throw new BackendError('limit', seatsFullMessage((team.data() as DocumentData).name as string, b));
        }
      }
      for (let i = 0; i < 6; i++) {
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const expiresAt = this.serverNow() + INVITE_TTL_MS;
        try {
          await setDoc(doc(this.db, 'invites', code), { teamId, createdBy: this.uid, expiresAt, used: false });
          return { code, teamId, expiresAt };
        } catch (e) {
          // A collision with a live code shows up as permission-denied (expired or used codes are
          // reissued). A non-manager fails every time.
          if (i === 5 || !String((e as { code?: string }).code).includes('permission-denied')) throw e;
        }
      }
      throw new BackendError('permission-denied', 'Only a manager can invite people.');
    }).catch((e: unknown) => {
      if (e instanceof BackendError && e.code === 'permission-denied') {
        throw new BackendError('permission-denied', 'Only a manager can invite people.');
      }
      throw e;
    });
  }

  async joinTeam(code: string, displayName: string): Promise<Team> {
    const c = code.trim();
    const me = displayName.trim();
    if (!/^\d{6}$/.test(c)) throw new BackendError('not-found', 'Codes are six digits.');
    if (!validName(me)) throw new BackendError('invalid', 'Your name can use letters, numbers, dots, dashes and underscores (no spaces).');
    return guard(async () => {
      // Say which code we are trying first; the rules allow one try every two seconds per device.
      try {
        await setDoc(doc(this.db, 'joinTickets', this.uid), { code: c, at: serverTimestamp() });
      } catch (e) {
        if (String((e as { code?: string }).code).includes('permission-denied')) {
          throw new BackendError('conflict', 'Too many tries. Wait a few seconds and try again.');
        }
        throw e;
      }
      const invRef = doc(this.db, 'invites', c);
      const inv = await getDoc(invRef);
      if (!inv.exists()) throw new BackendError('not-found', "That code isn't valid.");
      const d = inv.data() as DocumentData;
      if (d.used) throw new BackendError('conflict', 'That code was already used.');
      if (toMs(d.expiresAt, 0) <= this.serverNow()) throw new BackendError('expired', 'That code has expired. Ask for a new one.');
      const teamId = d.teamId as string;
      const b = writeBatch(this.db);
      b.update(invRef, { used: true });
      b.set(doc(this.db, 'teams', teamId, 'names', lower(me)), { uid: this.uid, name: me });
      b.set(this.memberRef(teamId), {
        name: me, role: 'member', lastSeen: serverTimestamp(), agent: null, project: '', joinedAt: serverTimestamp(), inviteCode: c,
      });
      b.set(this.myTeamRef(teamId), { addedAt: serverTimestamp() });
      // Takes a seat; the rules refuse it when the plan has none left.
      b.update(this.teamRef(teamId), { memberCount: increment(1) });
      try {
        await b.commit();
      } catch (e) {
        if (String((e as { code?: string }).code).includes('permission-denied')) {
          throw new BackendError('conflict', 'Could not join. That name may already be taken in this team, you may already be in it, the code was just used, or the team has no free seats (ask a manager to check /plan).');
        }
        throw e;
      }
      const t = await getDoc(this.teamRef(teamId));
      const x = t.data() as DocumentData;
      return { id: teamId, name: x.name, ownerUid: x.ownerUid, createdAt: toMs(x.createdAt, this.serverNow()) };
    });
  }

  async getTeam(teamId: string): Promise<Team | null> {
    return guard(async () => {
      const t = await getDoc(this.teamRef(teamId));
      return t.exists() ? toTeam(t, this.serverNow()) : null;
    });
  }

  async listMyTeams(): Promise<MyTeam[]> {
    return guard(async () => {
      const entries = await getDocs(collection(this.db, 'users', this.uid, 'teams'));
      const out: MyTeam[] = [];
      for (const e of entries.docs) {
        const teamId = e.id;
        let snap: DocumentSnapshot;
        try {
          snap = await getDoc(this.teamRef(teamId));
        } catch (err) {
          if (!String((err as { code?: string }).code).includes('permission-denied')) throw err;
          // No longer a member (left on another device, or removed): drop the stale entry.
          await deleteDoc(e.ref).catch(() => {});
          continue;
        }
        if (!snap.exists()) continue;
        const team = toTeam(snap, this.serverNow());
        if (team.closedAt !== undefined) {
          out.push({ team, role: null, name: '' });
          continue;
        }
        const m = await getDoc(this.memberRef(teamId));
        if (!m.exists()) continue;
        const md = m.data() as DocumentData;
        out.push({ team, role: md.role === 'manager' ? 'manager' : 'member', name: String(md.name ?? '') });
      }
      return out.sort((a, b) => b.team.createdAt - a.team.createdAt);
    });
  }

  async closeTeam(teamId: string): Promise<void> {
    return guard(async () => {
      const [team, owned] = await Promise.all([getDoc(this.teamRef(teamId)), getDoc(this.ownedRef())]);
      const mine = team.exists() && (team.data() as DocumentData).ownerUid === this.uid;
      const b = writeBatch(this.db);
      b.update(this.teamRef(teamId), { closedAt: serverTimestamp() });
      // Closing a team you own frees a place for another one.
      if (mine) {
        const count = owned.exists() ? Number((owned.data() as DocumentData).teams ?? 0) : 0;
        b.set(this.ownedRef(), { teams: Math.max(0, count - 1), lastClosed: teamId }, { merge: true });
      }
      await b.commit();
    }).catch((e: unknown) => {
      if (e instanceof BackendError && e.code === 'permission-denied') {
        throw new BackendError('permission-denied', 'Only the team owner can close the team.');
      }
      throw e;
    });
  }

  subscribeTeam(teamId: string, cb: (t: Team) => void): Unsubscribe {
    return onSnapshot(
      this.teamRef(teamId),
      (snap) => {
        // A write the service has not accepted yet could still be refused, so wait for its answer.
        if (snap.exists() && !snap.metadata.hasPendingWrites) cb(toTeam(snap, this.serverNow()));
      },
      (e) => this.onError?.(mapError(e)),
    );
  }

  private async dropMember(teamId: string, uid: string): Promise<void> {
    const m = await getDoc(this.memberRef(teamId, uid));
    if (!m.exists()) throw new BackendError('not-found', 'That person is not in this team.');
    const name = (m.data() as DocumentData).name as string;
    // Frees the seat in the same write; the rules tie the count to this exact removal.
    await runTransaction(this.db, async (tx) => {
      const team = await tx.get(this.teamRef(teamId));
      const count = (team.data() as DocumentData | undefined)?.memberCount;
      const n = typeof count === 'number' ? count : 0;
      tx.update(this.teamRef(teamId), { memberCount: Math.max(0, n - 1), lastRemoved: uid, lastRemovedAt: serverTimestamp() });
      tx.delete(this.memberRef(teamId, uid));
      tx.delete(doc(this.db, 'teams', teamId, 'names', lower(name)));
      if (uid === this.uid) tx.delete(this.myTeamRef(teamId));
    });
  }

  async removeMember(teamId: string, uid: string): Promise<void> {
    if (uid === this.uid) throw new BackendError('invalid', 'Use /leave to leave the team yourself.');
    return guard(() => this.dropMember(teamId, uid)).catch((e: unknown) => {
      if (e instanceof BackendError && e.code === 'permission-denied') {
        throw new BackendError('permission-denied', 'Only a manager can remove people, and the team owner cannot be removed.');
      }
      throw e;
    });
  }

  async leaveTeam(teamId: string): Promise<void> {
    return guard(() => this.dropMember(teamId, this.uid)).catch((e: unknown) => {
      if (e instanceof BackendError && e.code === 'permission-denied') {
        throw new BackendError('permission-denied', 'The team owner cannot leave the team.');
      }
      throw e;
    });
  }

  async promoteMember(teamId: string, uid: string): Promise<void> {
    return guard(() => updateDoc(this.memberRef(teamId, uid), { role: 'manager' })).catch((e: unknown) => {
      if (e instanceof BackendError && e.code === 'permission-denied') {
        throw new BackendError('permission-denied', 'Only a manager can make someone a manager.');
      }
      throw e;
    });
  }

  async heartbeat(teamId: string, info: PresenceInfo): Promise<void> {
    return guard(() =>
      updateDoc(this.memberRef(teamId), {
        lastSeen: serverTimestamp(), agent: info.agent, project: info.project.slice(0, 120),
      }),
    );
  }

  private watch<T>(q: Query, map: (d: QueryDocumentSnapshot, now: number) => T, cb: (v: T[]) => void): Unsubscribe {
    return onSnapshot(
      q,
      (snap) => {
        const now = this.serverNow();
        cb(snap.docs.map((d) => map(d, now)));
      },
      (e) => this.onError?.(mapError(e)),
    );
  }

  subscribeMembers(teamId: string, cb: (m: Member[]) => void): Unsubscribe {
    return this.watch(collection(this.db, 'teams', teamId, 'members'), toMember, cb);
  }

  async sendBroadcast(teamId: string, text: string): Promise<Broadcast> {
    const t = text.trim();
    if (!t || t.length > LIMITS.text) throw new BackendError('invalid', 'Message is empty or too long.');
    return guard(async () => {
      const fromName = await this.myName(teamId);
      const ref = doc(collection(this.db, 'teams', teamId, 'broadcasts'));
      const createdAt = this.serverNow();
      await setDoc(ref, { fromUid: this.uid, fromName, text: t, createdAt: serverTimestamp() });
      return { id: ref.id, fromUid: this.uid, fromName, text: t, createdAt };
    });
  }
  subscribeBroadcasts(teamId: string, cb: (b: Broadcast[]) => void): Unsubscribe {
    const q = query(collection(this.db, 'teams', teamId, 'broadcasts'), orderBy('createdAt', 'desc'), limit(200));
    return this.watch(q, toBroadcast, (v) => cb(v.reverse()));
  }

  async createTasks(
    teamId: string,
    items: { assigneeUid: string; assigneeName: string; text: string }[],
  ): Promise<Task[]> {
    if (items.length === 0) return [];
    if (items.length > LIMITS.assignees) throw new BackendError('invalid', `Assign at most ${LIMITS.assignees} people at once.`);
    const clean = items.map((it) => {
      const text = it.text.trim();
      if (!text || text.length > LIMITS.text) throw new BackendError('invalid', 'Task is empty or too long.');
      return { ...it, text };
    });
    return guard(async () => {
      const assignerName = await this.myName(teamId);
      const refs = clean.map(() => doc(collection(this.db, 'teams', teamId, 'tasks')));
      // One transaction for everyone: either all tasks exist or none do, so a retry never duplicates.
      const first = await runTransaction(this.db, async (tx) => {
        const team = await tx.get(this.teamRef(teamId));
        const seq = (team.data() as DocumentData).taskSeq as number;
        tx.update(this.teamRef(teamId), { taskSeq: seq + clean.length });
        clean.forEach((it, i) => {
          tx.set(refs[i]!, {
            num: seq + 1 + i, assigneeUid: it.assigneeUid, assigneeName: it.assigneeName,
            assignerUid: this.uid, assignerName, text: it.text, status: 'todo', note: '',
            createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
          });
        });
        return seq + 1;
      });
      const now = this.serverNow();
      return clean.map((it, i) => ({
        id: refs[i]!.id, num: first + i, assigneeUid: it.assigneeUid, assigneeName: it.assigneeName,
        assignerUid: this.uid, assignerName, text: it.text, status: 'todo' as const, note: '', createdAt: now, updatedAt: now,
      }));
    });
  }

  async updateTask(teamId: string, taskId: string, patch: { status: TaskStatus; note?: string }): Promise<void> {
    const data: DocumentData = { status: patch.status, updatedAt: serverTimestamp() };
    if (patch.note !== undefined) data.note = patch.note.slice(0, LIMITS.error);
    return guard(() => updateDoc(doc(this.db, 'teams', teamId, 'tasks', taskId), data));
  }
  subscribeTasks(teamId: string, cb: (t: Task[]) => void): Unsubscribe {
    const q = query(collection(this.db, 'teams', teamId, 'tasks'), orderBy('createdAt', 'desc'), limit(200));
    return this.watch(q, toTask, (v) => cb(v.reverse()));
  }

  async createRequest(
    teamId: string,
    input: { targetUid: string; targetName: string; question: string; parentId?: string },
  ): Promise<ReadRequest> {
    const question = input.question.trim();
    if (!question || question.length > LIMITS.text) throw new BackendError('invalid', 'Question is empty or too long.');
    return guard(async () => {
      const askerName = await this.myName(teamId);
      let thread = { parentId: '', conversationId: '', turn: 1 };
      if (input.parentId) {
        // The rules check the same things; these give clear messages first.
        const ps = await getDoc(doc(this.db, 'teams', teamId, 'requests', input.parentId));
        if (!ps.exists()) throw new BackendError('not-found', 'That question is gone.');
        const p = toRequest(ps, this.serverNow());
        if (p.askerUid !== this.uid) throw new BackendError('permission-denied', 'You can only follow up your own questions.');
        if (p.targetUid !== input.targetUid) throw new BackendError('invalid', `A follow-up goes to ${p.targetName}, who answered the question.`);
        if (p.status !== 'answered') throw new BackendError('conflict', 'You can follow up only an answered question.');
        if (p.turn + 1 > LIMITS.turns) throw new BackendError('invalid', `A conversation has at most ${LIMITS.turns} questions. Start a new one with /read.`);
        thread = { parentId: p.id, conversationId: conversationOf(p), turn: p.turn + 1 };
      }
      const ref = doc(collection(this.db, 'teams', teamId, 'requests'));
      const now = this.serverNow();
      // Every question counts toward the month; on Free the rules stop at the limit. Check first for a clear message.
      const usageRef = doc(this.db, 'teams', teamId, 'usage', usageMonth(now));
      const [usage, billing] = await Promise.all([getDoc(usageRef), getDoc(this.billingRef(teamId))]);
      const used = usage.exists() ? Number((usage.data() as DocumentData).questions ?? 0) : 0;
      const qLimit = questionLimit(toBilling(billing));
      if (qLimit !== null && used >= qLimit) throw new BackendError('limit', questionsUsedMessage());
      const r = {
        askerUid: this.uid, askerName, targetUid: input.targetUid, targetName: input.targetName, question,
        status: 'pending', answer: '', agent: '', error: '', movedFrom: [] as string[], ...thread,
      };
      const b = writeBatch(this.db);
      b.set(ref, { ...r, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      b.set(usageRef, { questions: increment(1), lastRequest: ref.id }, { merge: true });
      await b.commit();
      return { id: ref.id, ...r, createdAt: now, updatedAt: now, details: null } as ReadRequest;
    });
  }

  async rerouteRequest(teamId: string, requestId: string, target: { uid: string; name: string }): Promise<void> {
    return guard(async () => {
      const ref = doc(this.db, 'teams', teamId, 'requests', requestId);
      await runTransaction(this.db, async (tx) => {
        const s = await tx.get(ref);
        if (!s.exists()) throw new BackendError('not-found', 'Question not found.');
        const x = s.data() as DocumentData;
        if (x.status !== 'pending') throw new BackendError('conflict', 'That question is already being answered.');
        if (x.parentId) throw new BackendError('invalid', 'A follow-up stays with the person who answered. Ask someone else with /read.');
        if (x.targetUid === target.uid) return;
        tx.update(ref, {
          targetUid: target.uid, targetName: target.name,
          movedFrom: [...(x.movedFrom as string[]), x.targetUid as string], updatedAt: serverTimestamp(),
        });
      });
    });
  }

  async cancelRequest(teamId: string, requestId: string): Promise<void> {
    return guard(async () => {
      const ref = doc(this.db, 'teams', teamId, 'requests', requestId);
      const s = await getDoc(ref);
      const st = (s.data() as DocumentData | undefined)?.status;
      if (st !== 'pending' && st !== 'running') throw new BackendError('conflict', 'That question is already finished.');
      await updateDoc(ref, { status: 'cancelled', updatedAt: serverTimestamp() });
    });
  }

  async respondRequest(
    teamId: string,
    requestId: string,
    patch: { status: 'running' | 'answered' | 'declined' | 'failed'; answer?: string; agent?: string; error?: string; details?: AnswerDetails },
  ): Promise<void> {
    const data: DocumentData = { status: patch.status, updatedAt: serverTimestamp() };
    if (patch.details !== undefined) data.details = boundDetails(patch.details);
    if (patch.answer !== undefined) data.answer = patch.answer.slice(0, LIMITS.answer);
    if (patch.agent !== undefined) data.agent = patch.agent.slice(0, 20);
    if (patch.error !== undefined) data.error = patch.error.slice(0, LIMITS.error);
    return guard(async () => {
      const ref = doc(this.db, 'teams', teamId, 'requests', requestId);
      const s = await getDoc(ref);
      const st = (s.data() as DocumentData | undefined)?.status;
      if (st !== 'pending' && st !== 'running') throw new BackendError('conflict', 'That question is no longer open.');
      await updateDoc(ref, data);
    });
  }

  subscribeRequests(teamId: string, cb: (r: ReadRequest[]) => void): Unsubscribe {
    const col = collection(this.db, 'teams', teamId, 'requests');
    const parts: Record<string, ReadRequest[]> = { asker: [], target: [], moved: [] };
    const push = () => {
      const byId = new Map<string, ReadRequest>();
      for (const list of Object.values(parts)) for (const r of list) byId.set(r.id, r);
      cb([...byId.values()]);
    };
    const mk = (key: string, q: Query) =>
      onSnapshot(
        q,
        (snap) => {
          const now = this.serverNow();
          parts[key] = snap.docs.map((d) => toRequest(d, now));
          push();
        },
        (e) => this.onError?.(mapError(e)),
      );
    const unsubs = [
      // Bounded: only the most recent questions matter; older ones are finished history.
      mk('asker', query(col, where('askerUid', '==', this.uid), orderBy('updatedAt', 'desc'), limit(REQUEST_LIMIT))),
      mk('target', query(col, where('targetUid', '==', this.uid), orderBy('updatedAt', 'desc'), limit(REQUEST_LIMIT))),
      mk('moved', query(col, where('movedFrom', 'array-contains', this.uid), orderBy('updatedAt', 'desc'), limit(REQUEST_LIMIT))),
    ];
    return () => unsubs.forEach((u) => u());
  }

  // ───────────────────────── threads (private: only participants can read or write)

  async createThread(
    teamId: string,
    input: { kind: ThreadKind; taskId?: string; title: string; prUrl?: string; participants: { uid: string; name: string }[]; text: string },
  ): Promise<Thread> {
    if (input.kind !== 'followup' && input.kind !== 'review') throw new BackendError('invalid', 'Unknown kind of conversation.');
    const title = input.title.trim();
    const text = input.text.trim();
    if (!title || title.length > THREAD_LIMITS.title) throw new BackendError('invalid', 'Title is empty or too long.');
    if (!text || text.length > LIMITS.text) throw new BackendError('invalid', 'Message is empty or too long.');
    let prUrl = '';
    if (input.kind === 'review') {
      const pr = parsePrUrl(input.prUrl ?? '');
      if (!pr.ok) throw new BackendError('invalid', pr.error);
      prUrl = pr.url;
    } else if (input.prUrl) {
      throw new BackendError('invalid', 'Only a review has a pull request link.');
    }
    const others = [...new Set(input.participants.map((p) => p.uid))].filter((u) => u !== this.uid);
    if (others.length === 0) throw new BackendError('invalid', 'Choose at least one other person.');
    if (others.length + 1 > THREAD_LIMITS.participants) {
      throw new BackendError('invalid', `That is too many people (at most ${THREAD_LIMITS.participants}).`);
    }
    return guard(async () => {
      const meName = await this.myName(teamId);
      const names: string[] = [];
      for (const uid of others) {
        const m = await getDoc(this.memberRef(teamId, uid));
        if (!m.exists()) throw new BackendError('invalid', 'Everyone in a conversation must be in this team.');
        names.push((m.data() as DocumentData).name as string);
      }
      let taskNum = 0;
      if (input.taskId) {
        const t = await getDoc(doc(this.db, 'teams', teamId, 'tasks', input.taskId));
        if (!t.exists()) throw new BackendError('not-found', 'That task was not found.');
        taskNum = (t.data() as DocumentData).num as number;
      }
      const ref = doc(collection(this.db, 'teams', teamId, 'threads'));
      const now = this.serverNow();
      const data = {
        kind: input.kind, taskId: input.taskId ?? '', taskNum, title, prUrl,
        createdByUid: this.uid, createdByName: meName,
        participants: [this.uid, ...others], participantNames: [meName, ...names], status: 'open' as ThreadStatus,
        lastText: text.slice(0, THREAD_LIMITS.preview), lastFromUid: this.uid, lastFromName: meName, lastVerdict: '' as Verdict,
      };
      const b = writeBatch(this.db);
      b.set(ref, { ...data, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      b.set(doc(collection(ref, 'messages')), { fromUid: this.uid, fromName: meName, text, verdict: '', createdAt: serverTimestamp() });
      await b.commit();
      return { id: ref.id, ...data, createdAt: now, updatedAt: now };
    });
  }

  async postMessage(teamId: string, threadId: string, input: { text: string; verdict?: Verdict }): Promise<void> {
    const text = input.text.trim();
    const verdict = input.verdict ?? '';
    if (!text || text.length > LIMITS.text) throw new BackendError('invalid', 'Message is empty or too long.');
    if (!['', 'approved', 'changes', 'comment'].includes(verdict)) throw new BackendError('invalid', 'Unknown verdict.');
    return guard(async () => {
      const name = await this.myName(teamId);
      const tref = doc(this.db, 'teams', teamId, 'threads', threadId);
      const snap = await getDoc(tref); // a thread you are not in cannot even be read, so this is denied
      if (!snap.exists()) throw new BackendError('not-found', 'That conversation was not found.');
      const t = snap.data() as DocumentData;
      if (t.status !== 'open') throw new BackendError('conflict', 'This conversation is closed.');
      if (verdict !== '' && (t.kind !== 'review' || t.createdByUid === this.uid)) {
        throw new BackendError('invalid', 'Only a reviewer can approve or ask for changes.');
      }
      const b = writeBatch(this.db);
      b.set(doc(collection(tref, 'messages')), { fromUid: this.uid, fromName: name, text, verdict, createdAt: serverTimestamp() });
      b.update(tref, {
        updatedAt: serverTimestamp(), lastText: text.slice(0, THREAD_LIMITS.preview),
        lastFromUid: this.uid, lastFromName: name, lastVerdict: verdict,
      });
      await b.commit();
    });
  }

  async setThreadStatus(teamId: string, threadId: string, status: ThreadStatus): Promise<void> {
    if (status !== 'open' && status !== 'closed') throw new BackendError('invalid', 'Unknown status.');
    return guard(() => updateDoc(doc(this.db, 'teams', teamId, 'threads', threadId), { status }));
  }

  subscribeThreads(teamId: string, cb: (t: Thread[]) => void): Unsubscribe {
    const q = query(
      collection(this.db, 'teams', teamId, 'threads'),
      where('participants', 'array-contains', this.uid),
      orderBy('updatedAt', 'desc'),
      limit(100),
    );
    return this.watch(q, toThread, cb);
  }

  subscribeMessages(teamId: string, threadId: string, cb: (m: ThreadMessage[]) => void): Unsubscribe {
    const q = query(
      collection(this.db, 'teams', teamId, 'threads', threadId, 'messages'),
      orderBy('createdAt', 'asc'),
      limit(THREAD_LIMITS.messages),
    );
    return this.watch(q, toThreadMessage, cb);
  }

  private billingRef = (teamId: string) => doc(this.db, 'billing', teamId);

  async getPlan(teamId: string): Promise<PlanInfo> {
    return guard(async () => {
      const [billing, team, usage, account] = await Promise.all([
        getDoc(this.billingRef(teamId)),
        getDoc(this.teamRef(teamId)),
        getDoc(doc(this.db, 'teams', teamId, 'usage', usageMonth(this.serverNow()))),
        getDoc(doc(this.db, 'accounts', this.uid)).catch(() => null),
      ]);
      const count = (team.data() as DocumentData | undefined)?.memberCount;
      return {
        billing: toBilling(billing),
        account: account ? toAccount(account) : null,
        members: typeof count === 'number' ? count : 0,
        questions: usage.exists() ? Number((usage.data() as DocumentData).questions ?? 0) : 0,
      };
    });
  }

  async billing(teamId: string, action: BillingAction): Promise<{ url?: string; message: string }> {
    if (action.kind === 'upgrade') {
      // Paying happens on the website, signed in with the same account; it checks the team and the plan there.
      const q = new URLSearchParams({ plan: action.plan, team: teamId });
      return { url: `${this.siteUrl}/checkout?${q}`, message: 'Checkout page ready.' };
    }
    if (!this.billingUrl) throw new BackendError('unavailable', 'Paid plans are not available in this build of crewai yet.');
    const token = await this.auth?.currentUser?.getIdToken().catch(() => null);
    if (!token) throw new BackendError('permission-denied', 'Your sign-in expired. Restart crewai and try again.');
    const body = action.kind === 'change' ? { teamId, plan: action.plan } : { teamId };
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.billingUrl}/api/billing/${BILLING_PATH[action.kind]}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new BackendError('unavailable', "Can't reach the billing service. Check your connection and try again.");
    }
    const json = (await res.json().catch(() => ({}))) as { url?: unknown; message?: unknown };
    const message = typeof json.message === 'string' ? json.message.slice(0, 300) : '';
    if (!res.ok) {
      const code = res.status === 401 || res.status === 403 ? 'permission-denied'
        : res.status === 404 ? 'not-found' : res.status === 409 ? 'conflict' : res.status === 400 ? 'invalid' : 'unavailable';
      throw new BackendError(code, message || 'The billing service could not do that. Try again later.');
    }
    // Only a plain https link is passed on, and it is shown, never opened.
    const url = typeof json.url === 'string' && /^https:\/\/\S{4,2000}$/.test(json.url) ? json.url : undefined;
    return { url, message: message || (url ? 'Link ready.' : 'Done.') };
  }

  async close(): Promise<void> {
    await terminate(this.db).catch(() => {});
    await deleteApp(this.app).catch(() => {});
  }
}
