import { basename } from 'node:path';
import { BackendError, type Unsubscribe } from './backend.js';
import { COMMANDS, parseInput } from './commands.js';
import type { Session } from './config.js';
import { AgentControl } from './engine/agentControl.js';
import { Asking } from './engine/asking.js';
import { CommandBridge } from './engine/bridge.js';
import { ChatLog } from './engine/chatLog.js';
import { Conversations } from './engine/conversations.js';
import { EngineCore } from './engine/core.js';
import { Responder, type ConsentChoice } from './engine/responder.js';
import { TeamControl } from './engine/teamControl.js';
import type { EngineDeps, EngineState, Outcome, RawData } from './engine/types.js';
import { assignTasks, changeTask, OpsError } from './ops.js';
import { runPlan } from './planOps.js';
import { STATUS_WORD } from './present.js';
import { HEARTBEAT_MS, type Team, type TaskStatus, type Thread, type ThreadMessage, type ThreadStatus, type Verdict } from './types.js';

export type { Attention, EngineDeps, EngineState, Outcome } from './engine/types.js';

const HELP_FOOTER = '\nManagers: /team remove @name, /team promote @name.\nPlain text asks your own agent about this folder.';

/**
 * Everything the chat window (and the `crewai` command) does with a team, without any UI.
 * This class owns the lifecycle and routes commands; the work is done by its parts in `engine/`:
 * the chat log, the responder (teammates' questions to this laptop), asking, agents, team membership,
 * private conversations, and the bridge to the `crewai` command.
 */
export class Engine {
  private c: EngineCore;
  private agents: AgentControl;
  private responder: Responder;
  private asking: Asking;
  private chat: ChatLog;
  private bridge: CommandBridge;
  private teams: TeamControl;
  private convos: Conversations;
  private unsubs: Unsubscribe[] = [];
  private timers: NodeJS.Timeout[] = [];

  constructor(private d: EngineDeps) {
    this.c = new EngineCore(d);
    this.agents = new AgentControl(this.c);
    this.responder = new Responder(this.c, this.agents);
    this.asking = new Asking(this.c, this.agents, this.responder);
    this.chat = new ChatLog(this.c);
    this.bridge = new CommandBridge(this.c, this.responder);
    this.teams = new TeamControl(this.c);
    this.convos = new Conversations(this.c);
    this.c.recompute = () => this.recompute();
    this.c.heartbeat = () => this.heartbeat();
  }

  get state(): EngineState {
    return this.c.state;
  }
  subscribe(fn: () => void): Unsubscribe {
    return this.c.subscribe(fn);
  }
  /** Current time on the team service's clock, for choosing where a new chat starts. */
  time(): number {
    return this.c.now();
  }

  // ───────────────────────── lifecycle

  async start(team: Team): Promise<void> {
    const b = this.d.backend;
    b.onError = (e) => this.c.emit({
      error: e.code === 'permission-denied'
        ? 'You no longer have access to this team (you may have been removed). Restart crewai to join a team.'
        : e.message,
    });
    const headless = !!this.d.headless;
    this.c.set({ team, responder: headless ? false : this.responder.claim() });
    if (!headless) {
      void this.responder.repoFacts(); // ready before the first question arrives
      this.chat.startCounting(team.id);
      await this.agents.refresh(true);
      await this.heartbeat();
    }
    const raw: RawData = { members: [], tasks: [], broadcasts: [], requests: [], threads: [] };
    const arrived = new Set<string>();
    const upd = <K extends keyof RawData>(k: K) => (v: RawData[K]) => {
      raw[k] = v;
      arrived.add(k);
      if (!this.c.state.loaded && arrived.size === 5) this.c.set({ loaded: true });
      this.ingest(raw);
    };
    this.unsubs.push(
      b.subscribeTeam(team.id, (t) => {
        if (t.closedAt === undefined || this.c.leaving) return;
        this.c.stopped = true; // answer nothing more for a closed team
        this.c.emit({ inactive: true, attention: [] });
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
      this.timers.push(setInterval(() => this.bridge.takeApprovals(), Math.min(1000, tickMs)));
    }
    if (beatMs > 0 && !headless) this.timers.push(setInterval(() => void this.heartbeat(), beatMs));
    for (const t of this.timers) t.unref?.();
    this.c.emit({ ready: true });
  }

  async stop(): Promise<void> {
    this.c.stopped = true;
    this.unsubs.forEach((u) => u());
    this.timers.forEach(clearInterval);
    this.unsubs = [];
    this.timers = [];
    await this.responder.whenIdle();
    this.responder.release();
  }

  /** Begin writing to a session. `since` limits which team events are replayed into it. */
  attach(session: Session, since: number): void {
    this.c.session = session;
    this.c.since = since;
    this.c.emit({ entries: [...session.entries] });
    if (!this.c.state.responder) {
      this.c.sys('Another crewai window on this laptop answers teammates\' questions, so this one will not. Close it to answer here.');
    }
    this.recompute();
  }

  async tick(): Promise<void> {
    if (!this.d.headless && !this.c.state.responder && !this.c.stopped && this.responder.claim()) {
      this.c.emit({ responder: true });
      this.c.sys('This window now answers teammates\' questions.');
      void this.heartbeat();
    }
    this.bridge.takeJournal();
    this.bridge.takeApprovals();
    this.bridge.noticeTeamSwitch();
    this.recompute();
  }

  async heartbeat(): Promise<void> {
    const team = this.c.state.team;
    // Only the window that answers questions reports presence, so teammates see the right project.
    if (!team || this.c.stopped || !this.c.state.responder) return;
    try {
      await this.d.backend.heartbeat(team.id, { agent: this.c.state.agent, project: basename(this.d.folder) });
    } catch (e) {
      this.c.emit({ error: e instanceof BackendError ? e.message : 'Lost connection to the team.' });
    }
  }

  private ingest(raw: RawData): void {
    const me = raw.members.find((m) => m.uid === this.d.backend.uid) ?? null;
    this.c.set({ me, ...raw });
    this.recompute();
  }

  private recompute(): void {
    if (this.c.stopped) return;
    const me = this.c.state.me;
    if (me && this.c.session) this.chat.derive(me);
    if (me) this.responder.handleIncoming(me);
    this.c.emit({ attention: this.asking.attention() });
  }

  // ───────────────────────── the person's input

  async submit(raw: string): Promise<Outcome> {
    const p = parseInput(raw);
    const { team, me, inactive } = this.c.state;
    if (!team || !me || inactive) return {};
    try {
      switch (p.kind) {
        case 'empty':
          return {};
        case 'error':
          this.c.sys(p.message);
          return { keepDraft: true };
        case 'quit':
        case 'new':
        case 'tasks':
        case 'threads':
          return { action: p.kind };
        case 'followup':
          this.c.sys(await this.convos.followup(p));
          return {};
        case 'review':
          this.c.sys(await this.convos.review(p));
          return {};
        case 'help':
          this.c.sys(COMMANDS.map((x) => `${x.usage.padEnd(30)} ${x.desc}`).join('\n') + HELP_FOOTER);
          return {};
        case 'ask':
          return { keepDraft: !(await this.asking.askLocal(p.text)) };
        case 'read':
          return { keepDraft: !(await this.asking.read(p.target, p.question, me)) };
        case 'more':
          return { keepDraft: !(await this.asking.more(p.target, p.question)) };
        case 'task':
          await assignTasks(this.c.view(), p.assignees, p.text);
          return {};
        case 'broadcast':
          await this.d.backend.sendBroadcast(team.id, p.text);
          return {};
        case 'team':
          return await this.teams.command(p.sub, p.target);
        case 'agent':
          await this.agents.command(p.name);
          return {};
        case 'plan':
          {
            const r = await runPlan(this.c.view(), team.name, p.req);
            this.c.sys(r.text);
            // The person typed /plan upgrade or /plan manage: open the page they asked for.
            if (r.url && (p.req.sub === 'upgrade' || p.req.sub === 'manage') && this.d.openLink?.(r.url)) this.c.sys('Opened it in your browser.');
          }
          return {};
      }
    } catch (e) {
      this.c.sys(e instanceof BackendError || e instanceof OpsError ? e.message : 'Something went wrong. Try again.');
      return { keepDraft: true };
    }
    return {};
  }

  // ───────────────────────── questions

  /** Headless use: become the one process on this laptop that answers, if no window is doing it. */
  claimResponder(): boolean {
    if (this.c.state.responder) return true;
    const ok = this.responder.claim();
    if (ok) this.c.set({ responder: true });
    return ok;
  }
  /** Resolves once queued answering work has finished. */
  whenIdle(): Promise<void> {
    return this.responder.whenIdle();
  }
  /** Requests the person has already decided on in this process. */
  handledRequests(): ReadonlySet<string> {
    return this.responder.decided;
  }
  decideConsent(requestId: string, choice: ConsentChoice, via = ''): Promise<boolean> {
    return this.responder.decide(requestId, choice, via);
  }
  unseenAnswers(): number {
    return this.chat.unseenAnswers();
  }
  waitFor(requestId: string): void {
    this.asking.waitFor(requestId);
  }
  moveRequest(requestId: string, uid: string): Promise<void> {
    return this.asking.move(requestId, uid);
  }
  cancelRequest(requestId: string): Promise<void> {
    return this.asking.cancel(requestId);
  }

  // ───────────────────────── tasks

  async setTaskStatus(taskId: string, status: TaskStatus, note?: string): Promise<void> {
    const { team, me, tasks } = this.c.state;
    const t = tasks.find((x) => x.id === taskId);
    if (!team || !t || !me) return;
    try {
      if (!(await changeTask(this.c.view(), t, status, note))) this.c.sys(`T-${t.num} is already ${STATUS_WORD[status]}.`);
    } catch (e) {
      this.c.fail(e, "Couldn't update that task.");
    }
  }

  // ───────────────────────── private conversations

  unreadThreads(): Thread[] {
    return this.convos.unread();
  }
  markThreadSeen(threadId: string): void {
    this.convos.markSeen(threadId);
  }
  reply(threadId: string, text: string, verdict?: Verdict): Promise<string | null> {
    return this.convos.reply(threadId, text, verdict);
  }
  setThreadStatus(threadId: string, status: ThreadStatus): Promise<string | null> {
    return this.convos.setStatus(threadId, status);
  }
  subscribeThreadMessages(threadId: string, cb: (m: ThreadMessage[]) => void): () => void {
    return this.convos.subscribeMessages(threadId, cb);
  }
  followUpOnTask(taskNum: number, text: string, recipients: string[] = []): Promise<string> {
    return this.convos.followUpOnTask(taskNum, text, recipients);
  }

  // ───────────────────────── team

  isOwner(): boolean {
    return this.teams.isOwner();
  }
  leave(): Promise<string | null> {
    return this.teams.leave();
  }
}
