import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { pickAgent, redactSecrets, type AgentRunner } from './agents.js';
import { BackendError, type Backend, type Unsubscribe } from './backend.js';
import { COMMANDS, parseInput } from './commands.js';
import { ALLOW_DAYS, appendEntry, type Entry, type EntryKind, type LocalStore, type Session } from './config.js';
import { askTeammate, assignTasks, changeTask, findMember, OpsError } from './ops.js';
import { inviteLine, memberLine, STATUS_WORD, teamEvents, viaLabel } from './present.js';
import { startFollowup, startReview, unreadThreads, type ThreadCtx } from './threads.js';
import type { Thread, ThreadMessage, ThreadStatus, Verdict } from './types.js';
import {
  HEARTBEAT_MS,
  isOnline,
  type AgentName,
  type AgentPref,
  type Broadcast,
  type Member,
  type ReadRequest,
  type Task,
  type TaskStatus,
  type Team,
} from './types.js';

interface RawData {
  members: Member[];
  tasks: Task[];
  broadcasts: Broadcast[];
  requests: ReadRequest[];
  threads: Thread[];
}

export type Attention =
  | { type: 'consent'; request: ReadRequest }
  | {
      type: 'pending';
      request: ReadRequest;
      targetOnline: boolean;
      /** Teammates who are online and have an agent, other than the current target. */
      alternatives: Member[];
      /** True once the asker chose to wait; shown as a quiet one-line status. */
      compact: boolean;
    };

export interface EngineState {
  ready: boolean;
  team: Team | null;
  me: Member | null;
  members: Member[];
  tasks: Task[];
  broadcasts: Broadcast[];
  requests: ReadRequest[];
  threads: Thread[];
  entries: Entry[];
  agent: AgentName | null;
  available: AgentName[];
  pref: AgentPref;
  attention: Attention[];
  busy: string;
  now: number;
  error: string;
  /** False when another crewai window on this laptop answers teammates' questions. */
  responder: boolean;
  /** The owner closed this team while it was open here. */
  inactive: boolean;
  /** Every team list (members, tasks, broadcasts, questions, conversations) has arrived at least once. */
  loaded: boolean;
}

/** `keepDraft` tells the UI to put the text back in the message box because nothing was sent. */
export type Outcome = { action?: 'quit' | 'new' | 'tasks' | 'threads' | 'switch-team' | 'confirm-leave'; keepDraft?: boolean };

export interface EngineDeps {
  backend: Backend;
  store: LocalStore;
  runner: AgentRunner;
  folder: string;
  now?: () => number;
  /** 0 disables the timers (tests call tick() themselves). */
  tickMs?: number;
  heartbeatMs?: number;
  /**
   * For the `crewai` command: load the team and act, but do not answer teammates' questions, report presence,
   * detect agents up front, or change what the chat window has marked as seen. It may still answer one
   * question the person approved, after claiming the responder lock with `claimResponder()`.
   */
  headless?: boolean;
}

/** Approvals handed over by the `crewai` command are ignored after this long. */
const APPROVAL_TTL_MS = 10 * 60_000;

export class Engine {
  private s: EngineState;
  private listeners = new Set<() => void>();
  private unsubs: Unsubscribe[] = [];
  private timers: NodeJS.Timeout[] = [];
  private session: Session | null = null;
  private since = 0;
  private handled = new Set<string>();
  private dismissed = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private lastDetect = 0;
  private counter = 0;
  private stopped = false;
  private leaving = false;
  private readonly lockToken = randomBytes(8).toString('hex');
  private approvalsStamp = -1;
  private approvalsDone = new Set<string>();
  private switchNoticeFor = '';

  constructor(private d: EngineDeps) {
    this.s = {
      ready: false, team: null, me: null, members: [], tasks: [], broadcasts: [], requests: [], threads: [], entries: [],
      agent: null, available: [], pref: d.store.settings().agent, attention: [], busy: '', now: this.now(), error: '',
      responder: false, inactive: false, loaded: false,
    };
  }

  /** Resolves once queued answering work has finished. */
  whenIdle(): Promise<void> {
    return this.queue.catch(() => {});
  }

  /** Headless use: become the one process on this laptop that answers, if no window is doing it. */
  claimResponder(): boolean {
    if (this.s.responder) return true;
    const ok = this.d.store.claimResponder(this.lockToken);
    if (ok) this.s = { ...this.s, responder: true };
    return ok;
  }

  /** Requests the person has already decided on in this process. */
  handledRequests(): ReadonlySet<string> {
    return this.handled;
  }

  /** Server time (estimated). Event times come from the server, so compare against this, not the local clock. */
  private now(): number {
    return this.d.now?.() ?? this.d.backend.serverNow();
  }
  /** Current time on the team service's clock, for choosing where a new chat starts. */
  time(): number {
    return this.now();
  }
  get state(): EngineState {
    return this.s;
  }
  subscribe(fn: () => void): Unsubscribe {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(patch: Partial<EngineState> = {}): void {
    this.s = { ...this.s, ...patch, now: this.now() };
    for (const l of [...this.listeners]) l();
  }

  // ───────────────────────── lifecycle

  async start(team: Team): Promise<void> {
    const b = this.d.backend;
    b.onError = (e) => this.emit({
      error: e.code === 'permission-denied'
        ? 'You no longer have access to this team (you may have been removed). Restart crewai to join a team.'
        : e.message,
    });
    const headless = !!this.d.headless;
    this.s = { ...this.s, team, responder: headless ? false : this.d.store.claimResponder(this.lockToken) };
    if (!headless) {
      // Answers to my questions that arrive from now on count as unseen until a chat shows them.
      const now = this.now();
      this.d.store.updateSettings((s) => (s.answersSeenAt[team.id] === undefined ? { answersSeenAt: { ...s.answersSeenAt, [team.id]: now } } : {}));
      await this.refreshAgents(true);
      await this.heartbeat();
    }
    const raw: RawData = {
      members: [], tasks: [], broadcasts: [], requests: [], threads: [],
    };
    const arrived = new Set<string>();
    const upd = <K extends keyof typeof raw>(k: K) => (v: (typeof raw)[K]) => {
      raw[k] = v;
      arrived.add(k);
      if (!this.s.loaded && arrived.size === 5) this.s = { ...this.s, loaded: true };
      this.ingest(raw);
    };
    this.unsubs.push(
      b.subscribeTeam(team.id, (t) => {
        if (t.closedAt === undefined || this.leaving) return;
        this.stopped = true; // answer nothing more for a closed team
        this.emit({ inactive: true, attention: [] });
      }),
      b.subscribeMembers(team.id, upd('members')),
      b.subscribeBroadcasts(team.id, upd('broadcasts')),
      b.subscribeTasks(team.id, upd('tasks')),
      b.subscribeRequests(team.id, upd('requests')),
      b.subscribeThreads(team.id, upd('threads')),
    );
    const tickMs = this.d.tickMs ?? 5000;
    const beatMs = this.d.heartbeatMs ?? HEARTBEAT_MS;
    if (tickMs > 0 && !headless) {
      this.timers.push(setInterval(() => void this.tick(), tickMs));
      // Approvals given to a coding agent should take effect quickly, so look for them every second.
      this.timers.push(setInterval(() => this.takeApprovals(), Math.min(1000, tickMs)));
    }
    if (beatMs > 0 && !headless) this.timers.push(setInterval(() => void this.heartbeat(), beatMs));
    for (const t of this.timers) t.unref?.();
    this.emit({ ready: true });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubs.forEach((u) => u());
    this.timers.forEach(clearInterval);
    this.unsubs = [];
    this.timers = [];
    await this.queue.catch(() => {});
    this.d.store.releaseResponder(this.lockToken);
  }

  /** Begin writing to a session. `since` limits which team events are replayed into it. */
  attach(session: Session, since: number): void {
    this.session = session;
    this.since = since;
    this.emit({ entries: [...session.entries] });
    if (!this.s.responder) {
      this.sys('Another crewai window on this laptop answers teammates\' questions, so this one will not. Close it to answer here.');
    }
    this.recompute();
  }

  async tick(): Promise<void> {
    if (!this.d.headless && !this.s.responder && !this.stopped && this.d.store.claimResponder(this.lockToken)) {
      this.emit({ responder: true });
      this.sys('This window now answers teammates\' questions.');
      void this.heartbeat();
    }
    this.takeJournal();
    this.takeApprovals();
    this.noticeTeamSwitch();
    this.recompute();
  }

  // ───────────────────────── work done through the `crewai` command (usually by a coding agent)

  /** Show what was done through the command in this folder's chat, once, in time order. */
  private takeJournal(): void {
    const team = this.s.team;
    if (!team || !this.session || this.d.headless) return;
    for (const l of this.d.store.readJournal(this.d.folder)) {
      if (l.teamId !== team.id || l.at < this.since) continue;
      this.log('you', 'you', l.text, `j:${l.key}`, l.at, viaLabel(l.via));
    }
  }

  /** Carry out approvals the person gave their coding agent. Only the window that answers does this. */
  private takeApprovals(): void {
    const team = this.s.team;
    const me = this.s.me;
    if (!team || !me || this.d.headless || !this.s.responder || this.stopped) return;
    const stamp = this.d.store.approvalsStamp();
    if (stamp === this.approvalsStamp) return;
    this.approvalsStamp = stamp;
    const now = Date.now();
    for (const a of this.d.store.readApprovals()) {
      const key = `${a.requestId}:${a.at}`;
      if (this.approvalsDone.has(key) || a.teamId !== team.id || now - a.at > APPROVAL_TTL_MS || a.at > now + 60_000) continue;
      this.approvalsDone.add(key);
      const r = this.s.requests.find((x) => x.id === a.requestId);
      if (!r || r.targetUid !== me.uid || r.status !== 'pending') continue;
      void this.decideConsent(a.requestId, a.choice, a.via);
    }
  }

  /** The command switched this laptop to another team while this window is open on this one. */
  private noticeTeamSwitch(): void {
    const team = this.s.team;
    if (!team || !this.session || this.d.headless || this.leaving) return;
    const s = this.d.store.settings();
    if (!s.teamId || s.teamId === team.id || this.switchNoticeFor === s.teamId) return;
    this.switchNoticeFor = s.teamId;
    this.sys(`This laptop was switched to ${s.teamName || 'another team'} from the crewai command. This window stays on ${team.name}; the next crewai you open starts in ${s.teamName || 'that team'}. Type /team switch to change now.`);
  }

  async heartbeat(): Promise<void> {
    const team = this.s.team;
    // Only the window that answers questions reports presence, so teammates see the right project.
    if (!team || this.stopped || !this.s.responder) return;
    try {
      await this.d.backend.heartbeat(team.id, { agent: this.s.agent, project: basename(this.d.folder) });
    } catch (e) {
      this.emit({ error: e instanceof BackendError ? e.message : 'Lost connection to the team.' });
    }
  }

  // ───────────────────────── agents

  async refreshAgents(force = false): Promise<void> {
    if (!force && this.now() - this.lastDetect < 30_000) return;
    this.lastDetect = this.now();
    const available = await this.d.runner.detect();
    const pref = this.d.store.settings().agent;
    const { agent, fellBack } = pickAgent(pref, available);
    const changed = agent !== this.s.agent;
    this.emit({ available, agent, pref });
    if (fellBack && changed && this.session) this.log('system', '', `${pref} isn't available here, so crewai is using ${agent}.`, `fb:${pref}:${agent}`);
    if (changed) void this.heartbeat();
  }

  // ───────────────────────── log

  private log(kind: EntryKind, who: string, text: string, key: string, at = this.now(), meta?: string): void {
    const sess = this.session;
    if (!sess) return;
    const e = appendEntry(sess, { key, at, kind, who, text, meta });
    if (!e) return;
    this.d.store.saveSession(sess);
    this.emit({ entries: [...sess.entries] });
  }
  private sys(text: string): void {
    this.log('system', '', text, `s:${this.now()}:${++this.counter}`);
  }

  // ───────────────────────── incoming data

  private ingest(raw: RawData): void {
    const me = raw.members.find((m) => m.uid === this.d.backend.uid) ?? null;
    this.s = { ...this.s, me, members: raw.members, tasks: raw.tasks, broadcasts: raw.broadcasts, requests: raw.requests, threads: raw.threads };
    this.recompute();
  }

  private recompute(): void {
    if (this.stopped) return;
    const s = this.s;
    const me = s.me;
    if (me && this.session) this.deriveEntries(me);
    if (me) this.handleIncoming(me);
    this.emit({ attention: this.computeAttention() });
  }

  private deriveEntries(me: Member): void {
    const s = this.s;
    const since = this.since;
    const team = s.team;
    // Outcomes of my own questions are shown if no chat has shown them yet, even if they arrived
    // while crewai was closed or before this chat started.
    const seenAt = team ? this.d.store.settings().answersSeenAt[team.id] : undefined;
    const answersSince = seenAt === undefined ? since : Math.min(since, seenAt + 1);
    const { events, newestAnswer } = teamEvents(s, me, since, answersSince);
    for (const f of events) this.log(f.kind, f.who, f.text, f.key, f.at, f.meta);
    if (team && newestAnswer > (seenAt ?? -Infinity)) {
      this.d.store.updateSettings((cur) => (newestAnswer > (cur.answersSeenAt[team.id] ?? -Infinity)
        ? { answersSeenAt: { ...cur.answersSeenAt, [team.id]: newestAnswer } }
        : {}));
    }
  }

  /** Answers (or declines and failures) to my questions that no chat has shown yet. */
  unseenAnswers(): number {
    const team = this.s.team;
    const me = this.s.me;
    if (!team || !me) return 0;
    const seenAt = this.d.store.settings().answersSeenAt[team.id] ?? Infinity;
    return this.s.requests.filter(
      (r) => r.askerUid === me.uid && (r.status === 'answered' || r.status === 'declined' || r.status === 'failed') && r.updatedAt > seenAt,
    ).length;
  }

  // ───────────────────────── incoming questions (this laptop is the target)

  private handleIncoming(me: Member): void {
    const team = this.s.team;
    // Another window on this laptop (same account) answers; doing it here too would race it.
    if (!team || !this.s.responder) return;
    for (const r of this.s.requests) {
      if (r.targetUid !== me.uid || this.handled.has(r.id)) continue;
      if (r.status === 'running') {
        // Left over from a previous run that was interrupted.
        this.handled.add(r.id);
        void this.d.backend
          .respondRequest(team.id, r.id, { status: 'failed', error: 'Interrupted. Please ask again.' })
          .catch(() => {});
        continue;
      }
      if (r.status !== 'pending') continue;
      if (!this.s.agent) {
        this.handled.add(r.id);
        void this.d.backend
          .respondRequest(team.id, r.id, { status: 'failed', error: `${me.name} has no coding agent installed (Codex or Claude).` })
          .catch(() => {});
        this.sys(`${r.askerName} asked about your project, but no coding agent is installed.`);
        continue;
      }
      if (this.d.store.isAlwaysAllowed(team.id, r.askerUid)) {
        this.handled.add(r.id);
        this.sys(`${r.askerName} asked about your project (allowed without asking).`);
        this.enqueue(r);
      }
    }
  }

  private enqueue(r: ReadRequest): void {
    this.queue = this.queue.then(() => this.runRequest(r)).catch(() => {});
  }

  private async runRequest(r: ReadRequest): Promise<void> {
    const team = this.s.team;
    if (!team || this.stopped) return;
    try {
      await this.refreshAgents();
      const agent = this.s.agent;
      if (!agent) {
        await this.d.backend.respondRequest(team.id, r.id, { status: 'failed', error: 'No coding agent is installed.' });
        return;
      }
      await this.d.backend.respondRequest(team.id, r.id, { status: 'running', agent });
      this.emit({ busy: `Answering ${r.askerName}'s question with ${agent}…` });
      const result = await this.d.runner.run(agent, r.question, this.d.folder);
      this.emit({ busy: '' });
      // Strip anything that looks like a credential before the answer leaves this laptop.
      const clean = result.ok ? redactSecrets(result.text) : { text: result.text, count: 0 };
      await this.d.backend.respondRequest(
        team.id, r.id,
        result.ok ? { status: 'answered', answer: clean.text, agent } : { status: 'failed', error: result.text, agent },
      );
      this.sys(result.ok ? `Answered ${r.askerName}'s question.` : `Couldn't answer ${r.askerName}'s question.`);
      if (clean.count > 0) {
        this.sys(`Removed ${clean.count} value${clean.count > 1 ? 's' : ''} that looked like secrets from that answer before sending it.`);
      }
    } catch (e) {
      // Cancelled or moved while running: nothing to report back.
      if (!(e instanceof BackendError && (e.code === 'conflict' || e.code === 'permission-denied'))) {
        this.sys("Couldn't send an answer back.");
      }
    } finally {
      this.emit({ busy: '' });
    }
  }

  /**
   * The person's decision on a teammate's question, from the approval card or given to their coding agent
   * (`via` names it). Returns false when it was already decided or is no longer waiting.
   */
  async decideConsent(requestId: string, choice: 'once' | 'always' | 'decline', via = ''): Promise<boolean> {
    const team = this.s.team;
    const r = this.s.requests.find((x) => x.id === requestId);
    if (!team || !r || this.handled.has(requestId)) return false;
    this.handled.add(requestId);
    this.recompute();
    const by = via ? ` (${viaLabel(via)})` : '';
    if (choice === 'decline') {
      try {
        await this.d.backend.respondRequest(team.id, requestId, { status: 'declined' });
      } catch {
        /* already cancelled or moved */
      }
      this.sys(`You declined ${r.askerName}'s question${by}.`);
      return true;
    }
    if (choice === 'always') {
      this.d.store.allowAlways(team.id, r.askerUid);
      this.sys(`You allowed ${r.askerName}'s question${by}, and will allow their questions without asking for ${ALLOW_DAYS} days.`);
    } else {
      this.sys(`You allowed ${r.askerName}'s question once${by}.`);
    }
    this.enqueue(r);
    return true;
  }

  // ───────────────────────── asker-side cards

  private computeAttention(): Attention[] {
    const s = this.s;
    const me = s.me;
    if (!me) return [];
    const now = this.now();
    const out: Attention[] = [];
    for (const r of s.requests) {
      if (s.responder && r.targetUid === me.uid && r.status === 'pending' && !this.handled.has(r.id)) {
        out.push({ type: 'consent', request: r });
      }
    }
    for (const r of s.requests) {
      if (r.askerUid !== me.uid || r.status !== 'pending') continue;
      const target = s.members.find((m) => m.uid === r.targetUid);
      const targetOnline = !!target && isOnline(target, now);
      const alternatives = s.members.filter((m) => m.uid !== me.uid && m.uid !== r.targetUid && m.agent !== null && isOnline(m, now));
      out.push({ type: 'pending', request: r, targetOnline, alternatives, compact: this.dismissed.has(r.id) && !targetOnline });
    }
    return out;
  }

  waitFor(requestId: string): void {
    this.dismissed.add(requestId);
    const r = this.s.requests.find((x) => x.id === requestId);
    if (r) this.sys(`Waiting for ${r.targetName}. Your question stays saved.`);
    this.recompute();
  }

  async moveRequest(requestId: string, uid: string): Promise<void> {
    const team = this.s.team;
    const target = this.s.members.find((m) => m.uid === uid);
    const r = this.s.requests.find((x) => x.id === requestId);
    if (!team || !target || !r) return;
    try {
      await this.d.backend.rerouteRequest(team.id, requestId, { uid, name: target.name });
      this.dismissed.delete(requestId);
      this.sys(`Moved your question to ${target.name}. ${r.targetName}'s copy was cancelled.`);
    } catch (e) {
      this.sys(e instanceof BackendError ? e.message : "Couldn't move the question.");
    }
    this.recompute();
  }

  async cancelRequest(requestId: string): Promise<void> {
    const team = this.s.team;
    const r = this.s.requests.find((x) => x.id === requestId);
    if (!team || !r) return;
    try {
      await this.d.backend.cancelRequest(team.id, requestId);
      this.sys(`Cancelled your question to ${r.targetName}.`);
    } catch (e) {
      this.sys(e instanceof BackendError ? e.message : "Couldn't cancel.");
    }
    this.recompute();
  }

  // ───────────────────────── tasks

  async setTaskStatus(taskId: string, status: TaskStatus, note?: string): Promise<void> {
    const team = this.s.team;
    const t = this.s.tasks.find((x) => x.id === taskId);
    const me = this.s.me;
    if (!team || !t || !me) return;
    try {
      if (!(await changeTask(this.view(), t, status, note))) this.sys(`T-${t.num} is already ${STATUS_WORD[status]}.`);
    } catch (e) {
      this.sys(e instanceof BackendError ? e.message : "Couldn't update that task.");
    }
  }

  // ───────────────────────── commands

  async submit(raw: string): Promise<Outcome> {
    const p = parseInput(raw);
    const team = this.s.team;
    if (!team || !this.s.me || this.s.inactive) return {};
    try {
      switch (p.kind) {
        case 'empty':
          return {};
        case 'error':
          this.sys(p.message);
          return { keepDraft: true };
        case 'quit':
          return { action: 'quit' };
        case 'new':
          return { action: 'new' };
        case 'tasks':
          return { action: 'tasks' };
        case 'threads':
          return { action: 'threads' };
        case 'followup':
          this.sys(await startFollowup(this.threadCtx(), p));
          return {};
        case 'review':
          this.sys(await startReview(this.threadCtx(), p));
          return {};
        case 'help':
          this.sys(
            COMMANDS.map((c) => `${c.usage.padEnd(30)} ${c.desc}`).join('\n') +
              '\nManagers: /team remove @name, /team promote @name.\nPlain text asks your own agent about this folder.',
          );
          return {};
        case 'ask':
          return { keepDraft: !(await this.askLocal(p.text)) };
        case 'read': {
          if (!p.target) return { keepDraft: !(await this.askLocal(p.question, `/read ${p.question}`)) };
          const target = findMember(this.view(), p.target);
          if (target.uid === this.s.me.uid) return { keepDraft: !(await this.askLocal(p.question, `/read ${p.question}`)) };
          this.log('you', 'you', `/read @${target.name} ${p.question}`, `u:${this.now()}:${++this.counter}`);
          await askTeammate(this.view(), target.name, p.question);
          return {};
        }
        case 'task':
          await assignTasks(this.view(), p.assignees, p.text);
          return {};
        case 'broadcast':
          await this.d.backend.sendBroadcast(team.id, p.text);
          return {};
        case 'team':
          return await this.team(p.sub, p.target);
        case 'agent':
          await this.agentCommand(p.name);
          return {};
      }
    } catch (e) {
      this.sys(e instanceof BackendError || e instanceof OpsError ? e.message : 'Something went wrong. Try again.');
      return { keepDraft: true };
    }
    return {};
  }

  /** The team as the shared actions see it. */
  private view() {
    const team = this.s.team;
    const me = this.s.me;
    if (!team || !me) throw new BackendError('unavailable', 'Not connected to a team yet.');
    return { backend: this.d.backend, teamId: team.id, me, members: this.s.members, tasks: this.s.tasks };
  }

  // ───────────────────────── private conversations (follow-ups and reviews)

  private threadCtx(): ThreadCtx {
    const team = this.s.team;
    const me = this.s.me;
    if (!team || !me) throw new BackendError('unavailable', 'Not connected to a team yet.');
    return { backend: this.d.backend, teamId: team.id, me, members: this.s.members, tasks: this.s.tasks };
  }

  /** Conversations with something new for me. */
  unreadThreads(): Thread[] {
    const me = this.s.me;
    return me ? unreadThreads(this.s.threads, me.uid, this.d.store.settings().threadsSeen) : [];
  }

  /** Call when a conversation is opened or read, so it stops counting as new. */
  markThreadSeen(threadId: string): void {
    const t = this.s.threads.find((x) => x.id === threadId);
    if (!t) return;
    const seen = { ...this.d.store.settings().threadsSeen };
    if ((seen[threadId] ?? 0) >= t.updatedAt) return;
    seen[threadId] = t.updatedAt;
    const keep = Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, 300);
    this.d.store.saveSettings({ threadsSeen: Object.fromEntries(keep) });
    this.emit({});
  }

  async reply(threadId: string, text: string, verdict?: Verdict): Promise<string | null> {
    const team = this.s.team;
    if (!team) return 'Not connected to a team yet.';
    try {
      await this.d.backend.postMessage(team.id, threadId, { text, verdict });
      return null;
    } catch (e) {
      return e instanceof BackendError ? e.message : 'Could not send that. Try again.';
    }
  }

  async setThreadStatus(threadId: string, status: ThreadStatus): Promise<string | null> {
    const team = this.s.team;
    if (!team) return 'Not connected to a team yet.';
    try {
      await this.d.backend.setThreadStatus(team.id, threadId, status);
      return null;
    } catch (e) {
      return e instanceof BackendError ? e.message : 'Could not change that. Try again.';
    }
  }

  subscribeThreadMessages(threadId: string, cb: (m: ThreadMessage[]) => void): () => void {
    const team = this.s.team;
    return team ? this.d.backend.subscribeMessages(team.id, threadId, cb) : () => {};
  }

  /** Start a follow-up about a task from the task view. Returns an error message, or null when it was sent. */
  async followUpOnTask(taskNum: number, text: string, recipients: string[] = []): Promise<string> {
    try {
      return await startFollowup(this.threadCtx(), { taskNum, recipients, text });
    } catch (e) {
      return e instanceof BackendError ? e.message : 'Could not send that. Try again.';
    }
  }

  /** Returns true when an answer was shown. */
  private async askLocal(question: string, echo = question): Promise<boolean> {
    this.log('you', 'you', echo, `u:${this.now()}:${++this.counter}`);
    await this.refreshAgents();
    const agent = this.s.agent;
    if (!agent) {
      this.sys('No coding agent found on this laptop. Install Codex or Claude Code, then try again.');
      return false;
    }
    this.emit({ busy: `Asking ${agent} about ${basename(this.d.folder)}…` });
    try {
      const res = await this.d.runner.run(agent, question, this.d.folder);
      if (res.ok) this.log('agent', `your ${agent}`, res.text, `la:${this.now()}:${++this.counter}`, this.now(), `answered from ${basename(this.d.folder)} on this laptop`);
      else this.sys(res.text);
      return res.ok;
    } finally {
      this.emit({ busy: '' });
    }
  }

  /** The owner cannot leave a team behind: for them, leaving closes it for everyone. */
  isOwner(): boolean {
    return this.s.team?.ownerUid === this.d.backend.uid;
  }

  /** Call only after the person confirmed. Returns what to tell them, or null when it did not happen. */
  async leave(): Promise<string | null> {
    const team = this.s.team;
    if (!team || this.s.inactive || this.leaving) return null;
    const owner = this.isOwner();
    this.leaving = true;
    try {
      if (owner) await this.d.backend.closeTeam(team.id);
      else await this.d.backend.leaveTeam(team.id);
    } catch (e) {
      this.leaving = false;
      this.sys(e instanceof BackendError ? e.message : 'Could not leave the team. Try again.');
      return null;
    }
    this.d.store.forgetTeam(team.id);
    return owner ? `You closed ${team.name}. It is no longer active for anyone.` : `You left ${team.name}.`;
  }

  private async team(sub?: string, target?: string): Promise<Outcome> {
    const team = this.s.team!;
    const me = this.s.me!;
    if (sub === 'invite') {
      const inv = await this.d.backend.createInvite(team.id);
      this.sys(inviteLine(team.name, inv));
      return {};
    }
    if (sub === 'remove' || sub === 'promote') {
      if (!target) {
        this.sys(`Say who: /team ${sub} @name.`);
        return { keepDraft: true };
      }
      const who = findMember(this.view(), target);
      if (sub === 'remove') {
        await this.d.backend.removeMember(team.id, who.uid);
        this.sys(`Removed ${who.name} from ${team.name}. They can no longer see team messages, tasks or ask questions.`);
      } else {
        await this.d.backend.promoteMember(team.id, who.uid);
        this.sys(`${who.name} is now a manager and can invite and remove people.`);
      }
      return {};
    }
    if (sub === 'switch') {
      if (target) {
        this.sys('Type /team switch on its own. You pick the team on the next screen.');
        return { keepDraft: true };
      }
      return { action: 'switch-team' };
    }
    // Leaving cannot be undone, so the screen asks first and then calls leave().
    if (sub === 'leave') return { action: 'confirm-leave' };
    if (sub) {
      this.sys('Use /team, /invite, /leave, /team switch, /team remove @name or /team promote @name.');
      return { keepDraft: true };
    }
    const now = this.now();
    const lines = this.s.members.map((m) => memberLine(m, me.uid, now));
    const hint = me.role === 'manager'
      ? '\nType /invite to add someone, /team remove @name to remove someone, /team promote @name to add a manager.'
      : '';
    this.sys(`${team.name} · ${this.s.members.length} people\n${lines.join('\n')}\nEveryone can assign tasks and ask questions. Only managers invite and remove people.${hint}\nType /team switch to join or create another team without leaving this one.\n${this.isOwner() ? 'Type /leave to close this team for everyone.' : 'Type /leave to leave this team.'}`);
    return {};
  }

  private async agentCommand(name?: string): Promise<void> {
    if (!name) {
      const s = this.s;
      this.sys(`Using ${s.agent ?? 'no agent'} (setting: ${s.pref}). Installed: ${s.available.join(', ') || 'none'}. Change with /agent codex, /agent claude or /agent auto.`);
      return;
    }
    if (name !== 'codex' && name !== 'claude' && name !== 'auto') {
      this.sys('Choose codex, claude or auto.');
      return;
    }
    await this.refreshAgents(true);
    if (name !== 'auto' && !this.s.available.includes(name)) {
      this.sys(`${name} isn't installed on this laptop.`);
      return;
    }
    this.d.store.saveSettings({ agent: name });
    await this.refreshAgents(true);
    this.sys(`Now using ${this.s.agent ?? 'no agent'}.`);
  }
}
