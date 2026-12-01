import { randomBytes } from 'node:crypto';
import { redactSecrets } from '../agents.js';
import { BackendError } from '../backend.js';
import { ALLOW_DAYS } from '../config.js';
import { viaLabel } from '../present.js';
import type { Member, ReadRequest } from '../types.js';
import type { AgentControl } from './agentControl.js';
import type { EngineCore } from './core.js';

export type ConsentChoice = 'once' | 'always' | 'decline';

/**
 * Teammates' questions to this laptop: who answers them (one window per laptop holds the responder lock),
 * the person's approval, and running the local agent one question at a time.
 */
export class Responder {
  private readonly lockToken = randomBytes(8).toString('hex');
  private handled = new Set<string>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private c: EngineCore, private agents: AgentControl) {}

  /** Try to take the lock. Returns whether this process now answers. */
  claim(): boolean {
    return this.c.d.store.claimResponder(this.lockToken);
  }

  release(): void {
    this.c.d.store.releaseResponder(this.lockToken);
  }

  /** Requests the person has already decided on in this process. */
  get decided(): ReadonlySet<string> {
    return this.handled;
  }

  /** Resolves once queued answering work has finished. */
  whenIdle(): Promise<void> {
    return this.queue.catch(() => {});
  }

  /** Clear up questions to me that need no approval card: interrupted, unanswerable, or already allowed. */
  handleIncoming(me: Member): void {
    const { team, responder, requests, agent } = this.c.state;
    // Another window on this laptop (same account) answers; doing it here too would race it.
    if (!team || !responder) return;
    const backend = this.c.d.backend;
    for (const r of requests) {
      if (r.targetUid !== me.uid || this.handled.has(r.id)) continue;
      if (r.status === 'running') {
        // Left over from a previous run that was interrupted.
        this.handled.add(r.id);
        void backend.respondRequest(team.id, r.id, { status: 'failed', error: 'Interrupted. Please ask again.' }).catch(() => {});
        continue;
      }
      if (r.status !== 'pending') continue;
      if (!agent) {
        this.handled.add(r.id);
        void backend
          .respondRequest(team.id, r.id, { status: 'failed', error: `${me.name} has no coding agent installed (Codex or Claude).` })
          .catch(() => {});
        this.c.sys(`${r.askerName} asked about your project, but no coding agent is installed.`);
        continue;
      }
      if (this.c.d.store.isAlwaysAllowed(team.id, r.askerUid)) {
        this.handled.add(r.id);
        this.c.sys(`${r.askerName} asked about your project (allowed without asking).`);
        this.enqueue(r);
      }
    }
  }

  /** Questions to me that wait for the person's decision. */
  awaitingDecision(me: Member): ReadRequest[] {
    if (!this.c.state.responder) return [];
    return this.c.state.requests.filter((r) => r.targetUid === me.uid && r.status === 'pending' && !this.handled.has(r.id));
  }

  /**
   * The person's decision on a teammate's question, from the approval card or given to their coding agent
   * (`via` names it). Returns false when it was already decided or is no longer waiting.
   */
  async decide(requestId: string, choice: ConsentChoice, via = ''): Promise<boolean> {
    const team = this.c.state.team;
    const r = this.c.state.requests.find((x) => x.id === requestId);
    if (!team || !r || this.handled.has(requestId)) return false;
    this.handled.add(requestId);
    this.c.recompute();
    const by = via ? ` (${viaLabel(via)})` : '';
    if (choice === 'decline') {
      try {
        await this.c.d.backend.respondRequest(team.id, requestId, { status: 'declined' });
      } catch {
        /* already cancelled or moved */
      }
      this.c.sys(`You declined ${r.askerName}'s question${by}.`);
      return true;
    }
    if (choice === 'always') {
      this.c.d.store.allowAlways(team.id, r.askerUid);
      this.c.sys(`You allowed ${r.askerName}'s question${by}, and will allow their questions without asking for ${ALLOW_DAYS} days.`);
    } else {
      this.c.sys(`You allowed ${r.askerName}'s question once${by}.`);
    }
    this.enqueue(r);
    return true;
  }

  private enqueue(r: ReadRequest): void {
    this.queue = this.queue.then(() => this.run(r)).catch(() => {});
  }

  private async run(r: ReadRequest): Promise<void> {
    const team = this.c.state.team;
    if (!team || this.c.stopped) return;
    const backend = this.c.d.backend;
    try {
      await this.agents.refresh();
      const agent = this.c.state.agent;
      if (!agent) {
        await backend.respondRequest(team.id, r.id, { status: 'failed', error: 'No coding agent is installed.' });
        return;
      }
      await backend.respondRequest(team.id, r.id, { status: 'running', agent });
      this.c.emit({ busy: `Answering ${r.askerName}'s question with ${agent}…` });
      const result = await this.c.d.runner.run(agent, r.question, this.c.d.folder);
      this.c.emit({ busy: '' });
      // Strip anything that looks like a credential before the answer leaves this laptop.
      const clean = result.ok ? redactSecrets(result.text) : { text: result.text, count: 0 };
      await backend.respondRequest(
        team.id, r.id,
        result.ok ? { status: 'answered', answer: clean.text, agent } : { status: 'failed', error: result.text, agent },
      );
      this.c.sys(result.ok ? `Answered ${r.askerName}'s question.` : `Couldn't answer ${r.askerName}'s question.`);
      if (clean.count > 0) {
        this.c.sys(`Removed ${clean.count} value${clean.count > 1 ? 's' : ''} that looked like secrets from that answer before sending it.`);
      }
    } catch (e) {
      // Cancelled or moved while running: nothing to report back.
      if (!(e instanceof BackendError && (e.code === 'conflict' || e.code === 'permission-denied'))) {
        this.c.sys("Couldn't send an answer back.");
      }
    } finally {
      this.c.emit({ busy: '' });
    }
  }
}
