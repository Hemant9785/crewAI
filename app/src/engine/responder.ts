import { randomBytes } from 'node:crypto';
import { redactSecrets } from '../agents.js';
import { boundDetails } from '../answerDetails.js';
import { BackendError } from '../backend.js';
import { ALLOW_DAYS } from '../config.js';
import { buildAnswerPrompt, DEFAULT_POLICY, ownerNotes, repoFacts, unsafeAnswerFolder } from '../harness.js';
import { viaLabel } from '../present.js';
import { conversationOf, FOLLOWUP_ALLOW_MS, type AnswerDetails, type Member, type ReadRequest } from '../types.js';
import type { AgentControl } from './agentControl.js';
import type { EngineCore } from './core.js';

export type ConsentChoice = 'once' | 'always' | 'decline';

// A glob such as "**/secrets/**" as a regular expression over repository-relative paths.
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
/** A pattern without "/" also matches the file name in any folder. */
export function deniedPath(path: string, globs: string[]): boolean {
  const name = path.split('/').pop() ?? path;
  return globs.some((g) => {
    const re = globToRegExp(g);
    return re.test(path) || (!g.includes('/') && re.test(name));
  });
}

/** Secret-looking values removed from the answer and from every text field of its details. */
function redactAnswer(text: string, details: AnswerDetails): { text: string; details: AnswerDetails; count: number } {
  let count = 0;
  const clean = (s: string) => {
    const r = redactSecrets(s);
    count += r.count;
    return r.text;
  };
  const out = clean(text);
  const d: AnswerDetails = {
    ...details,
    sources: details.sources.map((s) => ({ ...s, why: clean(s.why) })),
    notFound: details.notFound.map(clean),
    followUps: details.followUps.map(clean),
    refusals: details.refusals.map(clean),
  };
  return { text: out, details: d, count };
}

/**
 * Teammates' questions to this laptop: who answers them (one window per laptop holds the responder lock),
 * the person's approval, and running the local agent one question at a time through the answering harness.
 */
export class Responder {
  private readonly lockToken = randomBytes(8).toString('hex');
  private handled = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private facts: { at: number; value: ReturnType<typeof repoFacts> } | null = null;

  /** Branch, commit and changes of the folder, read at most once a minute (and ahead of the first question). */
  repoFacts(): ReturnType<typeof repoFacts> {
    const now = Date.now();
    if (!this.facts || now - this.facts.at > 60_000) this.facts = { at: now, value: repoFacts(this.c.d.folder) };
    return this.facts.value;
  }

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

  /** Resolves once queued answering work, and any `git` run for repository facts, has finished. */
  async whenIdle(): Promise<void> {
    await this.queue.catch(() => {});
    await this.facts?.value.catch(() => {});
  }

  /** The approved question a follow-up continues, when it may run without asking again. */
  private allowedParent(r: ReadRequest, me: Member): ReadRequest | null {
    if (!r.parentId) return null;
    const p = this.c.state.requests.find((x) => x.id === r.parentId);
    if (!p || p.targetUid !== me.uid || p.askerUid !== r.askerUid || p.status !== 'answered') return null;
    return this.c.now() - p.updatedAt < FOLLOWUP_ALLOW_MS ? p : null;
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
      if (this.allowedParent(r, me)) {
        this.handled.add(r.id);
        this.c.sys(`${r.askerName} followed up on the question you allowed.`);
        this.enqueue(r, `a follow-up within ${FOLLOWUP_ALLOW_MS / 60_000} minutes of a question ${me.name} allowed`);
        continue;
      }
      if (this.c.d.store.isAlwaysAllowed(team.id, r.askerUid)) {
        this.handled.add(r.id);
        this.c.sys(`${r.askerName} asked about your project (allowed without asking).`);
        this.enqueue(r, `${me.name} allowed ${r.askerName}'s questions for ${ALLOW_DAYS} days`);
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
    const how = choice === 'always' ? `allowed ${r.askerName}'s questions for ${ALLOW_DAYS} days` : 'allowed it once';
    this.enqueue(r, `${how}${via ? `, through ${via}` : ''}`);
    return true;
  }

  private enqueue(r: ReadRequest, approval: string): void {
    this.queue = this.queue.then(() => this.run(r, approval)).catch(() => {});
  }

  private async run(r: ReadRequest, approval: string): Promise<void> {
    const { team, me } = this.c.state;
    if (!team || !me || this.c.stopped) return;
    const backend = this.c.d.backend;
    const folder = this.c.d.folder;
    const what = r.parentId ? 'follow-up' : 'question';
    try {
      await this.agents.refresh();
      const agent = this.c.state.agent;
      if (!agent) {
        await backend.respondRequest(team.id, r.id, { status: 'failed', error: 'No coding agent is installed.' });
        return;
      }
      if (unsafeAnswerFolder(folder)) {
        await backend.respondRequest(team.id, r.id, {
          status: 'failed', error: `${me.name} has crewai open in a home folder, so their agent does not answer from it. Ask them to open crewai in a project folder.`,
        });
        this.c.sys(`Didn't answer ${r.askerName}: crewai is open in your home folder. Open it in a project folder to answer questions.`);
        return;
      }
      await backend.respondRequest(team.id, r.id, { status: 'running', agent });
      this.c.emit({ busy: `Answering ${r.askerName}'s ${what} with ${agent}…` });

      // Everything the agent is told about the situation comes from crewai, not from the question.
      const conversation = conversationOf(r);
      const history = this.c.state.requests
        .filter((x) => conversationOf(x) === conversation && x.turn < r.turn && x.status === 'answered' && x.targetUid === me.uid)
        .sort((a, b) => a.turn - b.turn)
        .map((x) => ({ question: x.question, answer: x.answer }));
      const { repo, isGitRepo } = await this.repoFacts();
      const asker = this.c.state.members.find((m) => m.uid === r.askerUid);
      const policy = DEFAULT_POLICY;
      const prompt = buildAnswerPrompt({
        ownerName: me.name, teamName: team.name, askerName: r.askerName, askerRole: asker?.role ?? 'member', approval,
        repo, isGitRepo, ownerNotes: ownerNotes(folder), policy, history, question: r.question,
      });
      const store = this.c.d.store;
      const previous = r.parentId ? store.agentSession(conversation, agent) : '';
      const runner = this.c.d.runner;
      const result = runner.answer
        ? await runner.answer(agent, { question: r.question, ...prompt, session: previous ? { id: previous } : null }, folder)
        : { ...(await runner.run(agent, r.question, folder)), sessionId: '', parsed: null, resumed: false };
      this.c.emit({ busy: '' });
      if (!result.ok) {
        await backend.respondRequest(team.id, r.id, { status: 'failed', error: result.text, agent });
        this.c.sys(`Couldn't answer ${r.askerName}'s ${what}.`);
        return;
      }
      if (result.sessionId) store.saveAgentSession(conversation, agent, result.sessionId);

      // Sources outside the repository or on the deny list are dropped; secret-looking values are removed from
      // every field before anything leaves this laptop.
      const parsedDetails = result.parsed?.details;
      const sources = (parsedDetails?.sources ?? []).filter((s) => !deniedPath(s.path, policy.denyPaths));
      const details = boundDetails({ ...(parsedDetails ?? {}), sources, repo });
      const clean = redactAnswer(result.text, details);
      await backend.respondRequest(team.id, r.id, { status: 'answered', answer: clean.text, agent, details: clean.details });
      this.c.sys(`Answered ${r.askerName}'s ${what}.`);
      if (clean.details.refusals.length) {
        this.c.sys(`Your ${agent} declined part of it: ${clean.details.refusals.join(' · ')}`);
      }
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
