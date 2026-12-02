import { randomInt, randomUUID } from 'node:crypto';
import { boundDetails } from './answerDetails.js';
import { BackendError, type Backend, type Unsubscribe } from './backend.js';
import {
  conversationOf,
  INVITE_TTL_MS,
  validName,
  LIMITS,
  type AnswerDetails,
  type Account,
  type Billing,
  type BillingAction,
  type Broadcast,
  type PlanInfo,
  isPaid,
  PLAN_LIMITS,
  ownedTeamLimit,
  memberLimit,
  questionLimit,
  usageMonth,
  type Invite,
  type Member,
  type MyTeam,
  type PresenceInfo,
  type ReadRequest,
  type Task,
  type TaskStatus,
  type Team,
  type Thread,
  type ThreadKind,
  type ThreadMessage,
  type ThreadStatus,
  type Verdict,
  THREAD_LIMITS,
} from './types.js';
import { parsePrUrl } from './pr.js';
import { ownedTeamsMessage, questionsUsedMessage, seatsFullMessage } from './plans.js';

interface TeamRow extends Team {
  taskSeq: number;
}
interface InviteRow {
  teamId: string;
  expiresAt: number;
  used: boolean;
  createdBy: string;
}

/**
 * Shared in-memory "cloud" for tests and demos. It enforces the same rules the
 * Firestore security rules enforce, so flow tests catch permission mistakes.
 */
export class MemoryStore {
  teams = new Map<string, TeamRow>();
  members = new Map<string, Map<string, Member>>();
  invites = new Map<string, InviteRow>();
  broadcasts = new Map<string, Broadcast[]>();
  tasks = new Map<string, Task[]>();
  requests = new Map<string, ReadRequest[]>();
  threads = new Map<string, Thread[]>();
  threadMessages = new Map<string, ThreadMessage[]>();
  /** Plans, as the billing service would write them after the payment provider confirms. */
  billing = new Map<string, Billing>();
  /** People's own plans, by uid (the billing service writes them). */
  accounts = new Map<string, Account>();
  /** Questions per team and month: `${teamId}/${usageMonth}`. */
  usage = new Map<string, number>();
  /** What managers asked the billing service for, newest last. */
  billingCalls: { teamId: string; uid: string; action: BillingAction }[] = [];
  private listeners = new Set<() => void>();

  /**
   * `unlimited` lifts the Free plan's limits for every team, for demos and for tests about other things. Plan tests
   * leave it off, so this service enforces the same limits as firestore.rules.
   */
  constructor(public now: () => number = Date.now, private opts: { unlimited?: boolean } = {}) {}

  /** The billing service's write after a webhook (null: back to Free). */
  setBilling(teamId: string, b: Billing | null): void {
    if (b) this.billing.set(teamId, { ...b });
    else this.billing.delete(teamId);
    this.changed();
  }
  /** The billing service's write of a person's plan (null: none). */
  setAccount(uid: string, a: Account | null): void {
    if (a) this.accounts.set(uid, structuredClone(a));
    else this.accounts.delete(uid);
    this.changed();
  }
  /** How many open teams this person may own (the rules' teamAllowance). */
  ownedTeamAllowance(uid: string): number {
    return this.opts.unlimited ? Number.MAX_SAFE_INTEGER : ownedTeamLimit(this.accounts.get(uid) ?? null);
  }
  /** The plan the limits use. */
  planOf(teamId: string): Billing | null {
    if (this.opts.unlimited) {
      return { plan: 'enterprise', status: 'active', seats: 1_000_000, interval: '', currentPeriodEnd: 0, cancelAtPeriodEnd: false, provider: 'invoice', ownerUid: '' };
    }
    return this.billing.get(teamId) ?? null;
  }

  listen(fn: () => void): Unsubscribe {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  changed(): void {
    for (const l of [...this.listeners]) l();
  }
  backendFor(uid: string): Backend {
    return new MemoryBackend(this, uid);
  }
}

const checkName = (s: string, what: string): string => {
  const t = s.trim();
  if (!validName(t)) throw new BackendError('invalid', `${what} can use letters, numbers, dots, dashes and underscores (no spaces).`);
  return t;
};

const bounded = (s: string, max: number, what: string): string => {
  const t = s.trim();
  if (!t) throw new BackendError('invalid', `${what} can't be empty.`);
  if (t.length > max) throw new BackendError('invalid', `${what} is too long.`);
  return t;
};

class MemoryBackend implements Backend {
  constructor(
    private s: MemoryStore,
    public readonly uid: string,
  ) {}

  serverNow(): number {
    return this.s.now();
  }

  private member(teamId: string, uid = this.uid): Member | undefined {
    return this.s.members.get(teamId)?.get(uid);
  }
  private requireMember(teamId: string): Member {
    const m = this.member(teamId);
    if (!m) throw new BackendError('permission-denied', 'You are not in this team.');
    if (this.s.teams.get(teamId)?.closedAt !== undefined) {
      throw new BackendError('permission-denied', 'This team is no longer active.');
    }
    return m;
  }
  private teamView(teamId: string): Team | null {
    const t = this.s.teams.get(teamId);
    if (!t) return null;
    const view: Team = { id: t.id, name: t.name, ownerUid: t.ownerUid, createdAt: t.createdAt };
    return t.closedAt === undefined ? view : { ...view, closedAt: t.closedAt };
  }
  private nameTaken(teamId: string, name: string): boolean {
    return [...(this.s.members.get(teamId)?.values() ?? [])].some(
      (m) => m.name.toLowerCase() === name.toLowerCase() && m.uid !== this.uid,
    );
  }

  async createTeam(teamName: string, displayName: string): Promise<Team> {
    const name = bounded(teamName, LIMITS.name, 'Team name');
    const me = checkName(displayName, 'Your name');
    const owned = [...this.s.teams.values()].filter((t) => t.ownerUid === this.uid && t.closedAt === undefined).length;
    const allowed = this.s.ownedTeamAllowance(this.uid);
    if (owned >= allowed) throw new BackendError('limit', ownedTeamsMessage(owned, allowed));
    const id = randomUUID();
    const now = this.s.now();
    const team: TeamRow = { id, name, ownerUid: this.uid, createdAt: now, taskSeq: 0 };
    this.s.teams.set(id, team);
    this.s.members.set(
      id,
      new Map([[this.uid, { uid: this.uid, name: me, role: 'manager', lastSeen: now, agent: null, project: '', joinedAt: now }]]),
    );
    this.s.changed();
    return { id, name, ownerUid: this.uid, createdAt: now };
  }

  async createInvite(teamId: string): Promise<Invite> {
    const me = this.requireMember(teamId);
    if (me.role !== 'manager') throw new BackendError('permission-denied', 'Only a manager can invite people.');
    this.checkSeat(teamId);
    let code = '';
    do {
      code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    } while (this.s.invites.has(code) && this.s.invites.get(code)!.expiresAt > this.s.now());
    const expiresAt = this.s.now() + INVITE_TTL_MS;
    this.s.invites.set(code, { teamId, expiresAt, used: false, createdBy: this.uid });
    this.s.changed();
    return { code, teamId, expiresAt };
  }

  async joinTeam(code: string, displayName: string): Promise<Team> {
    const me = checkName(displayName, 'Your name');
    const inv = this.s.invites.get(code.trim());
    if (!inv) throw new BackendError('not-found', "That code isn't valid.");
    if (inv.used) throw new BackendError('conflict', 'That code was already used.');
    if (inv.expiresAt <= this.s.now()) throw new BackendError('expired', 'That code has expired. Ask for a new one.');
    if (this.s.teams.get(inv.teamId)?.closedAt !== undefined) throw new BackendError('conflict', 'That team is no longer active.');
    if (this.member(inv.teamId)) throw new BackendError('conflict', "You're already in this team.");
    if (this.nameTaken(inv.teamId, me)) throw new BackendError('conflict', 'That name is taken in this team. Pick another.');
    this.checkSeat(inv.teamId);
    inv.used = true;
    const now = this.s.now();
    this.s.members.get(inv.teamId)!.set(this.uid, {
      uid: this.uid, name: me, role: 'member', lastSeen: now, agent: null, project: '', joinedAt: now,
    });
    this.s.changed();
    const t = this.s.teams.get(inv.teamId)!;
    return { id: t.id, name: t.name, ownerUid: t.ownerUid, createdAt: t.createdAt };
  }

  private checkSeat(teamId: string): void {
    const b = this.s.planOf(teamId);
    if ((this.s.members.get(teamId)?.size ?? 0) >= memberLimit(b)) {
      throw new BackendError('limit', seatsFullMessage(this.s.teams.get(teamId)?.name ?? 'This team', b));
    }
  }

  async getTeam(teamId: string): Promise<Team | null> {
    if (!this.member(teamId)) throw new BackendError('permission-denied', 'You are not in this team.');
    return this.teamView(teamId);
  }

  async listMyTeams(): Promise<MyTeam[]> {
    const out: MyTeam[] = [];
    for (const [teamId, ms] of this.s.members) {
      const m = ms.get(this.uid);
      const team = this.teamView(teamId);
      if (!m || !team) continue;
      // Like the real rules: a closed team's membership details can no longer be read.
      out.push(team.closedAt === undefined ? { team, role: m.role, name: m.name } : { team, role: null, name: '' });
    }
    return out.sort((a, b) => b.team.createdAt - a.team.createdAt);
  }

  async closeTeam(teamId: string): Promise<void> {
    this.requireMember(teamId);
    const t = this.s.teams.get(teamId)!;
    if (t.ownerUid !== this.uid) throw new BackendError('permission-denied', 'Only the team owner can close the team.');
    t.closedAt = this.s.now();
    this.s.changed();
  }

  subscribeTeam(teamId: string, cb: (t: Team) => void): Unsubscribe {
    let last = '';
    const push = () => {
      const v = this.member(teamId) ? this.teamView(teamId) : null;
      const j = JSON.stringify(v);
      if (!v || j === last) return;
      last = j;
      cb(v);
    };
    push();
    return this.s.listen(push);
  }

  private drop(teamId: string, uid: string): void {
    const team = this.s.teams.get(teamId)!;
    if (uid === team.ownerUid) {
      throw new BackendError('permission-denied', uid === this.uid ? 'The team owner cannot leave the team.' : 'The team owner cannot be removed.');
    }
    if (!this.member(teamId, uid)) throw new BackendError('not-found', 'That person is not in this team.');
    this.s.members.get(teamId)!.delete(uid);
    this.s.changed();
  }

  async removeMember(teamId: string, uid: string): Promise<void> {
    const me = this.requireMember(teamId);
    if (uid === this.uid) throw new BackendError('invalid', 'Use /leave to leave the team yourself.');
    if (me.role !== 'manager') throw new BackendError('permission-denied', 'Only a manager can remove people, and the team owner cannot be removed.');
    this.drop(teamId, uid);
  }

  async leaveTeam(teamId: string): Promise<void> {
    this.requireMember(teamId);
    this.drop(teamId, this.uid);
  }

  async promoteMember(teamId: string, uid: string): Promise<void> {
    const me = this.requireMember(teamId);
    if (me.role !== 'manager') throw new BackendError('permission-denied', 'Only a manager can make someone a manager.');
    const m = this.member(teamId, uid);
    if (!m) throw new BackendError('not-found', 'That person is not in this team.');
    if (m.role === 'manager') throw new BackendError('permission-denied', 'Only a manager can make someone a manager.');
    m.role = 'manager';
    this.s.changed();
  }

  async heartbeat(teamId: string, info: PresenceInfo): Promise<void> {
    const me = this.requireMember(teamId);
    me.lastSeen = this.s.now();
    me.agent = info.agent;
    me.project = info.project.slice(0, 120);
    this.s.changed();
  }

  private sub<T>(teamId: string, read: () => T, cb: (v: T) => void): Unsubscribe {
    let last = '';
    const push = () => {
      if (!this.member(teamId) || this.s.teams.get(teamId)?.closedAt !== undefined) return;
      const v = read();
      const j = JSON.stringify(v);
      if (j === last) return;
      last = j;
      cb(structuredClone(v));
    };
    push();
    return this.s.listen(push);
  }

  subscribeMembers(teamId: string, cb: (m: Member[]) => void): Unsubscribe {
    return this.sub(teamId, () => [...(this.s.members.get(teamId)?.values() ?? [])], cb);
  }

  async sendBroadcast(teamId: string, text: string): Promise<Broadcast> {
    const me = this.requireMember(teamId);
    const b: Broadcast = {
      id: randomUUID(), fromUid: this.uid, fromName: me.name,
      text: bounded(text, LIMITS.text, 'Message'), createdAt: this.s.now(),
    };
    const list = this.s.broadcasts.get(teamId) ?? [];
    list.push(b);
    this.s.broadcasts.set(teamId, list);
    this.s.changed();
    return b;
  }
  subscribeBroadcasts(teamId: string, cb: (b: Broadcast[]) => void): Unsubscribe {
    return this.sub(teamId, () => this.s.broadcasts.get(teamId) ?? [], cb);
  }

  async createTasks(
    teamId: string,
    items: { assigneeUid: string; assigneeName: string; text: string }[],
  ): Promise<Task[]> {
    const me = this.requireMember(teamId);
    if (items.length > LIMITS.assignees) throw new BackendError('invalid', `Assign at most ${LIMITS.assignees} people at once.`);
    // Validate everything first so the write is all-or-nothing, like the Firestore transaction.
    const clean = items.map((it) => {
      if (!this.member(teamId, it.assigneeUid)) throw new BackendError('invalid', `${it.assigneeName} is not in this team.`);
      return { ...it, text: bounded(it.text, LIMITS.text, 'Task') };
    });
    const team = this.s.teams.get(teamId)!;
    const now = this.s.now();
    const out: Task[] = clean.map((it) => ({
      id: randomUUID(), num: ++team.taskSeq,
      assigneeUid: it.assigneeUid, assigneeName: it.assigneeName,
      assignerUid: this.uid, assignerName: me.name,
      text: it.text, status: 'todo', note: '', createdAt: now, updatedAt: now,
    }));
    const list = this.s.tasks.get(teamId) ?? [];
    list.push(...out);
    this.s.tasks.set(teamId, list);
    this.s.changed();
    return structuredClone(out);
  }

  async updateTask(teamId: string, taskId: string, patch: { status: TaskStatus; note?: string }): Promise<void> {
    const me = this.requireMember(teamId);
    const t = this.s.tasks.get(teamId)?.find((x) => x.id === taskId);
    if (!t) throw new BackendError('not-found', 'Task not found.');
    const allowed = t.assigneeUid === this.uid || t.assignerUid === this.uid || me.role === 'manager';
    if (!allowed) throw new BackendError('permission-denied', "You can't change this task.");
    t.status = patch.status;
    if (patch.note !== undefined) t.note = patch.note.slice(0, LIMITS.error);
    t.updatedAt = this.s.now();
    this.s.changed();
  }
  subscribeTasks(teamId: string, cb: (t: Task[]) => void): Unsubscribe {
    return this.sub(teamId, () => this.s.tasks.get(teamId) ?? [], cb);
  }

  async createRequest(
    teamId: string,
    input: { targetUid: string; targetName: string; question: string; parentId?: string },
  ): Promise<ReadRequest> {
    const me = this.requireMember(teamId);
    const target = this.member(teamId, input.targetUid);
    if (!target || target.name !== input.targetName) throw new BackendError('invalid', `${input.targetName} is not in this team.`);
    let thread = { parentId: '', conversationId: '', turn: 1 };
    if (input.parentId) {
      // Same rules as firestore.rules: my own answered question to the same person, the next turn, within the limit.
      const p = this.s.requests.get(teamId)?.find((x) => x.id === input.parentId);
      if (!p || p.askerUid !== this.uid) throw new BackendError('permission-denied', 'You can only follow up your own questions.');
      if (p.targetUid !== input.targetUid) throw new BackendError('invalid', `A follow-up goes to ${p.targetName}, who answered the question.`);
      if (p.status !== 'answered') throw new BackendError('conflict', 'You can follow up only an answered question.');
      if (p.turn + 1 > LIMITS.turns) throw new BackendError('invalid', `A conversation has at most ${LIMITS.turns} questions. Start a new one with /read.`);
      thread = { parentId: p.id, conversationId: conversationOf(p), turn: p.turn + 1 };
    }
    const question = bounded(input.question, LIMITS.text, 'Question');
    const now = this.s.now();
    const usageKey = `${teamId}/${usageMonth(now)}`;
    const used = this.s.usage.get(usageKey) ?? 0;
    const qLimit = questionLimit(this.s.planOf(teamId));
    if (qLimit !== null && used >= qLimit) throw new BackendError('limit', questionsUsedMessage());
    this.s.usage.set(usageKey, used + 1);
    const r: ReadRequest = {
      id: randomUUID(), askerUid: this.uid, askerName: me.name,
      targetUid: input.targetUid, targetName: input.targetName,
      question,
      status: 'pending', answer: '', agent: '', error: '', movedFrom: [], createdAt: now, updatedAt: now,
      ...thread, details: null,
    };
    const list = this.s.requests.get(teamId) ?? [];
    list.push(r);
    this.s.requests.set(teamId, list);
    this.s.changed();
    return structuredClone(r);
  }

  private req(teamId: string, id: string): ReadRequest {
    this.requireMember(teamId);
    const r = this.s.requests.get(teamId)?.find((x) => x.id === id);
    if (!r) throw new BackendError('not-found', 'Question not found.');
    return r;
  }

  async rerouteRequest(teamId: string, id: string, target: { uid: string; name: string }): Promise<void> {
    const r = this.req(teamId, id);
    if (r.askerUid !== this.uid) throw new BackendError('permission-denied', 'Only the asker can move a question.');
    if (r.status !== 'pending') throw new BackendError('conflict', "That question is already being answered.");
    if (r.parentId) throw new BackendError('invalid', 'A follow-up stays with the person who answered. Ask someone else with /read.');
    if (!this.member(teamId, target.uid)) throw new BackendError('invalid', `${target.name} is not in this team.`);
    if (target.uid === r.targetUid) return;
    r.movedFrom = [...r.movedFrom, r.targetUid];
    r.targetUid = target.uid;
    r.targetName = target.name;
    r.updatedAt = this.s.now();
    this.s.changed();
  }

  async cancelRequest(teamId: string, id: string): Promise<void> {
    const r = this.req(teamId, id);
    if (r.askerUid !== this.uid) throw new BackendError('permission-denied', 'Only the asker can cancel.');
    if (r.status !== 'pending' && r.status !== 'running') throw new BackendError('conflict', 'That question is already finished.');
    r.status = 'cancelled';
    r.updatedAt = this.s.now();
    this.s.changed();
  }

  async respondRequest(
    teamId: string,
    id: string,
    patch: { status: 'running' | 'answered' | 'declined' | 'failed'; answer?: string; agent?: string; error?: string; details?: AnswerDetails },
  ): Promise<void> {
    const r = this.req(teamId, id);
    if (r.targetUid !== this.uid) throw new BackendError('permission-denied', "This question isn't yours to answer.");
    if (r.status !== 'pending' && r.status !== 'running') throw new BackendError('conflict', 'That question is no longer open.');
    if (patch.status === 'running' && r.status !== 'pending') throw new BackendError('conflict', 'Already running.');
    r.status = patch.status;
    if (patch.answer !== undefined) r.answer = patch.answer.slice(0, LIMITS.answer);
    if (patch.agent !== undefined) r.agent = patch.agent.slice(0, 20);
    if (patch.error !== undefined) r.error = patch.error.slice(0, LIMITS.error);
    if (patch.details !== undefined) r.details = boundDetails(patch.details);
    r.updatedAt = this.s.now();
    this.s.changed();
  }

  subscribeRequests(teamId: string, cb: (r: ReadRequest[]) => void): Unsubscribe {
    return this.sub(
      teamId,
      () =>
        (this.s.requests.get(teamId) ?? []).filter(
          (r) => r.askerUid === this.uid || r.targetUid === this.uid || r.movedFrom.includes(this.uid),
        ),
      cb,
    );
  }

  // ───────────────────────── threads

  private thread(teamId: string, id: string): Thread {
    this.requireMember(teamId);
    const t = (this.s.threads.get(teamId) ?? []).find((x) => x.id === id);
    // A thread you are not in looks exactly like one that does not exist.
    if (!t || !t.participants.includes(this.uid)) throw new BackendError('permission-denied', "You aren't part of that conversation.");
    return t;
  }

  async createThread(
    teamId: string,
    input: { kind: ThreadKind; taskId?: string; title: string; prUrl?: string; participants: { uid: string; name: string }[]; text: string },
  ): Promise<Thread> {
    const me = this.requireMember(teamId);
    if (input.kind !== 'followup' && input.kind !== 'review') throw new BackendError('invalid', 'Unknown kind of conversation.');
    const title = bounded(input.title, THREAD_LIMITS.title, 'Title');
    const text = bounded(input.text, LIMITS.text, 'Message');
    let prUrl = '';
    if (input.kind === 'review') {
      const pr = parsePrUrl(input.prUrl ?? '');
      if (!pr.ok) throw new BackendError('invalid', pr.error);
      prUrl = pr.url;
    } else if (input.prUrl) {
      throw new BackendError('invalid', 'Only a review has a pull request link.');
    }
    let taskId = '';
    let taskNum = 0;
    if (input.taskId) {
      const t = (this.s.tasks.get(teamId) ?? []).find((x) => x.id === input.taskId);
      if (!t) throw new BackendError('not-found', 'That task was not found.');
      taskId = t.id;
      taskNum = t.num;
    }
    const others = [...new Set(input.participants.map((p) => p.uid))].filter((u) => u !== this.uid);
    if (others.length === 0) throw new BackendError('invalid', 'Choose at least one other person.');
    if (others.length + 1 > THREAD_LIMITS.participants) {
      throw new BackendError('invalid', `That is too many people (at most ${THREAD_LIMITS.participants}).`);
    }
    const names: string[] = [me.name];
    for (const uid of others) {
      const m = this.member(teamId, uid);
      if (!m) throw new BackendError('invalid', 'Everyone in a conversation must be in this team.');
      names.push(m.name);
    }
    const now = this.s.now();
    const thread: Thread = {
      id: randomUUID(), kind: input.kind, taskId, taskNum, title, prUrl,
      createdByUid: this.uid, createdByName: me.name,
      participants: [this.uid, ...others], participantNames: names, status: 'open',
      lastText: text.slice(0, THREAD_LIMITS.preview), lastFromUid: this.uid, lastFromName: me.name, lastVerdict: '',
      createdAt: now, updatedAt: now,
    };
    const list = this.s.threads.get(teamId) ?? [];
    list.push(thread);
    this.s.threads.set(teamId, list);
    this.s.threadMessages.set(thread.id, [{ id: randomUUID(), fromUid: this.uid, fromName: me.name, text, verdict: '', createdAt: now }]);
    this.s.changed();
    return structuredClone(thread);
  }

  async postMessage(teamId: string, threadId: string, input: { text: string; verdict?: Verdict }): Promise<void> {
    const me = this.requireMember(teamId);
    const t = this.thread(teamId, threadId);
    if (t.status !== 'open') throw new BackendError('conflict', 'This conversation is closed.');
    const text = bounded(input.text, LIMITS.text, 'Message');
    const verdict = input.verdict ?? '';
    if (!['', 'approved', 'changes', 'comment'].includes(verdict)) throw new BackendError('invalid', 'Unknown verdict.');
    if (verdict !== '' && (t.kind !== 'review' || t.createdByUid === this.uid)) {
      throw new BackendError('invalid', 'Only a reviewer can approve or ask for changes.');
    }
    const now = this.s.now();
    this.s.threadMessages.get(t.id)!.push({ id: randomUUID(), fromUid: this.uid, fromName: me.name, text, verdict, createdAt: now });
    t.lastText = text.slice(0, THREAD_LIMITS.preview);
    t.lastFromUid = this.uid;
    t.lastFromName = me.name;
    t.lastVerdict = verdict;
    t.updatedAt = now;
    this.s.changed();
  }

  async setThreadStatus(teamId: string, threadId: string, status: ThreadStatus): Promise<void> {
    const t = this.thread(teamId, threadId);
    if (t.createdByUid !== this.uid) throw new BackendError('permission-denied', 'Only the person who started this can close it.');
    if (status !== 'open' && status !== 'closed') throw new BackendError('invalid', 'Unknown status.');
    t.status = status;
    this.s.changed();
  }

  subscribeThreads(teamId: string, cb: (t: Thread[]) => void): Unsubscribe {
    return this.sub(
      teamId,
      () =>
        (this.s.threads.get(teamId) ?? [])
          .filter((t) => t.participants.includes(this.uid))
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 100),
      cb,
    );
  }

  subscribeMessages(teamId: string, threadId: string, cb: (m: ThreadMessage[]) => void): Unsubscribe {
    return this.sub(
      teamId,
      () => {
        const t = (this.s.threads.get(teamId) ?? []).find((x) => x.id === threadId);
        if (!t || !t.participants.includes(this.uid)) return [];
        return (this.s.threadMessages.get(threadId) ?? []).slice(-THREAD_LIMITS.messages);
      },
      cb,
    );
  }

  async getPlan(teamId: string): Promise<PlanInfo> {
    this.requireMember(teamId);
    const b = this.s.billing.get(teamId) ?? null;
    const a = this.s.accounts.get(this.uid) ?? null;
    return {
      billing: b ? { ...b } : null,
      account: a ? structuredClone(a) : null,
      members: this.s.members.get(teamId)?.size ?? 0,
      questions: this.s.usage.get(`${teamId}/${usageMonth(this.s.now())}`) ?? 0,
    };
  }

  /**
   * Behaves like the billing service for the checks the app relies on: managers only (except for your own plan),
   * links never opened, and plans change only through setBilling/setAccount (as after the provider confirms).
   */
  async billing(teamId: string, action: BillingAction): Promise<{ url?: string; message: string }> {
    const me = this.requireMember(teamId);
    const own = action.kind === 'remove' || action.kind === 'manage' || action.kind === 'change';
    if (me.role !== 'manager' && !own) throw new BackendError('permission-denied', 'Only a manager can put a team on a plan.');
    const b = this.s.billing.get(teamId) ?? null;
    const a = this.s.accounts.get(this.uid) ?? null;
    const members = this.s.members.get(teamId)?.size ?? 0;
    this.s.billingCalls.push({ teamId, uid: this.uid, action: structuredClone(action) });
    const fits = (limit: number) => {
      if (members > limit) throw new BackendError('conflict', `This team has ${members} members; plans cover up to ${limit} per team.`);
    };
    switch (action.kind) {
      case 'upgrade':
        fits(PLAN_LIMITS[action.plan].members);
        if (a && isPaid(a)) throw new BackendError('conflict', 'You already have a plan. Put this team on it with /plan add, or switch plans with /plan change.');
        if (b && isPaid(b)) throw new BackendError('conflict', 'This team is already on a paid plan.');
        return { url: `https://pay.example.test/checkout?team=${encodeURIComponent(teamId)}&plan=${action.plan}`, message: 'Checkout link ready. The first month is free.' };
      case 'add':
        if (!a || !isPaid(a)) throw new BackendError('not-found', 'You have no paid plan. Start one with /plan upgrade.');
        fits(a.membersPerTeam);
        if (a.teams.includes(teamId)) return { message: 'This team is already on your plan.' };
        if (a.teams.length >= a.teamsLimit) throw new BackendError('conflict', 'Your plan has no team left. Remove one with /plan remove in that team.');
        if (b && isPaid(b) && b.ownerUid !== this.uid) throw new BackendError('conflict', "This team is already on someone else's plan.");
        return { message: 'This team is now on your plan.' };
      case 'remove':
        if (!a || !a.teams.includes(teamId)) throw new BackendError('not-found', 'This team is not on your plan.');
        return { message: 'This team is off your plan and back on Free.' };
      case 'change':
        if (!a || !isPaid(a) || a.provider !== 'paddle') throw new BackendError('not-found', 'You have no card or UPI plan to change.');
        if (a.plan === action.plan) return { message: `You already have the ${action.plan} plan.` };
        if (a.teams.length > PLAN_LIMITS[action.plan].teams) throw new BackendError('conflict', 'Remove teams with /plan remove first.');
        return { message: `Switching to ${action.plan}.` };
      case 'manage':
        if (!a || a.provider !== 'paddle') throw new BackendError('not-found', 'You have no card or UPI plan to manage.');
        return { url: 'https://pay.example.test/portal', message: 'Billing portal link ready.' };
    }
  }

  async close(): Promise<void> {}
}
