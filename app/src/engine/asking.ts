import { basename } from 'node:path';
import { askTeammate, findMember, followUp, followUpParent } from '../ops.js';
import { isOnline, type Member } from '../types.js';
import type { AgentControl } from './agentControl.js';
import type { EngineCore } from './core.js';
import type { Responder } from './responder.js';
import type { Attention } from './types.js';

/** Questions the person asks: their own agent about this folder, or a teammate's agent about theirs. */
export class Asking {
  /** Questions the person chose to keep waiting on; their card shrinks to one line. */
  private waiting = new Set<string>();

  constructor(private c: EngineCore, private agents: AgentControl, private responder: Responder) {}

  /** Cards that need the person: approvals first, then their own questions that are still waiting. */
  attention(): Attention[] {
    const { me, members, requests } = this.c.state;
    if (!me) return [];
    const now = this.c.now();
    const out: Attention[] = this.responder.awaitingDecision(me).map((request) => ({ type: 'consent', request }));
    for (const r of requests) {
      if (r.askerUid !== me.uid || r.status !== 'pending') continue;
      const target = members.find((m) => m.uid === r.targetUid);
      const targetOnline = !!target && isOnline(target, now);
      const alternatives = members.filter((m) => m.uid !== me.uid && m.uid !== r.targetUid && m.agent !== null && isOnline(m, now));
      out.push({ type: 'pending', request: r, targetOnline, alternatives, compact: this.waiting.has(r.id) && !targetOnline });
    }
    return out;
  }

  /** `/read`: no name or my own name asks my agent; otherwise the question goes to that teammate. */
  async read(target: string | undefined, question: string, me: Member): Promise<boolean> {
    if (!target) return this.askLocal(question, `/read ${question}`);
    const who = findMember(this.c.view(), target);
    if (who.uid === me.uid) return this.askLocal(question, `/read ${question}`);
    this.c.echo(`/read @${who.name} ${question}`);
    await askTeammate(this.c.view(), who.name, question);
    return true;
  }

  /** `/more`: a follow-up to my latest answer (from that teammate, if named). */
  async more(target: string | undefined, question: string): Promise<boolean> {
    const view = this.c.view();
    const parent = followUpParent(view, this.c.state.requests, this.c.now(), target);
    this.c.echo(`/more @${parent.targetName} ${question}`);
    await followUp(view, parent, question);
    return true;
  }

  /** Ask this laptop's agent about this folder. Returns true when an answer was shown. */
  async askLocal(question: string, echo = question): Promise<boolean> {
    this.c.echo(echo);
    await this.agents.refresh();
    const agent = this.c.state.agent;
    if (!agent) {
      this.c.sys('No coding agent found on this laptop. Install Codex or Claude Code, then try again.');
      return false;
    }
    const folder = basename(this.c.d.folder);
    this.c.emit({ busy: `Asking ${agent} about ${folder}…` });
    try {
      const res = await this.c.d.runner.run(agent, question, this.c.d.folder);
      if (res.ok) this.c.log('agent', `your ${agent}`, res.text, this.c.key('la'), this.c.now(), `answered from ${folder} on this laptop`);
      else this.c.sys(res.text);
      return res.ok;
    } finally {
      this.c.emit({ busy: '' });
    }
  }

  waitFor(requestId: string): void {
    this.waiting.add(requestId);
    const r = this.c.state.requests.find((x) => x.id === requestId);
    if (r) this.c.sys(`Waiting for ${r.targetName}. Your question stays saved.`);
    this.c.recompute();
  }

  async move(requestId: string, uid: string): Promise<void> {
    const { team, members, requests } = this.c.state;
    const target = members.find((m) => m.uid === uid);
    const r = requests.find((x) => x.id === requestId);
    if (!team || !target || !r) return;
    try {
      await this.c.d.backend.rerouteRequest(team.id, requestId, { uid, name: target.name });
      this.waiting.delete(requestId);
      this.c.sys(`Moved your question to ${target.name}. ${r.targetName}'s copy was cancelled.`);
    } catch (e) {
      this.c.fail(e, "Couldn't move the question.");
    }
    this.c.recompute();
  }

  async cancel(requestId: string): Promise<void> {
    const team = this.c.state.team;
    const r = this.c.state.requests.find((x) => x.id === requestId);
    if (!team || !r) return;
    try {
      await this.c.d.backend.cancelRequest(team.id, requestId);
      this.c.sys(`Cancelled your question to ${r.targetName}.`);
    } catch (e) {
      this.c.fail(e, "Couldn't cancel.");
    }
    this.c.recompute();
  }
}
