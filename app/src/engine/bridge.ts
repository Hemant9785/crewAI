import { viaLabel } from '../present.js';
import type { EngineCore } from './core.js';
import type { Responder } from './responder.js';

/** Approvals handed over by the `crewai` command are ignored after this long. */
const APPROVAL_TTL_MS = 10 * 60_000;

/**
 * Work done through the `crewai` command (usually by a coding agent) while this window is open:
 * shows it in the chat, carries out approvals, and notes a team switch.
 */
export class CommandBridge {
  private approvalsStamp = -1;
  private approvalsDone = new Set<string>();
  private switchNoticeFor = '';

  constructor(private c: EngineCore, private responder: Responder) {}

  /** Show what was done through the command in this folder's chat, once, in time order. */
  takeJournal(): void {
    const team = this.c.state.team;
    if (!team || !this.c.session || this.c.d.headless) return;
    for (const l of this.c.d.store.readJournal(this.c.d.folder)) {
      if (l.teamId !== team.id || l.at < this.c.since) continue;
      this.c.log('you', 'you', l.text, `j:${l.key}`, l.at, viaLabel(l.via));
    }
  }

  /** Carry out approvals the person gave their coding agent. Only the window that answers does this. */
  takeApprovals(): void {
    const { team, me, responder, requests } = this.c.state;
    if (!team || !me || this.c.d.headless || !responder || this.c.stopped) return;
    const stamp = this.c.d.store.approvalsStamp();
    if (stamp === this.approvalsStamp) return;
    this.approvalsStamp = stamp;
    // Approvals are stamped with this laptop's clock, so compare with it, not the service's.
    const now = Date.now();
    for (const a of this.c.d.store.readApprovals()) {
      const key = `${a.requestId}:${a.at}`;
      if (this.approvalsDone.has(key) || a.teamId !== team.id || now - a.at > APPROVAL_TTL_MS || a.at > now + 60_000) continue;
      this.approvalsDone.add(key);
      const r = requests.find((x) => x.id === a.requestId);
      if (!r || r.targetUid !== me.uid || r.status !== 'pending') continue;
      void this.responder.decide(a.requestId, a.choice, a.via);
    }
  }

  /** The command switched this laptop to another team while this window is open on this one. */
  noticeTeamSwitch(): void {
    const team = this.c.state.team;
    if (!team || !this.c.session || this.c.d.headless || this.c.leaving) return;
    const s = this.c.d.store.settings();
    if (!s.teamId || s.teamId === team.id || this.switchNoticeFor === s.teamId) return;
    this.switchNoticeFor = s.teamId;
    this.c.sys(`This laptop was switched to ${s.teamName || 'another team'} from the crewai command. This window stays on ${team.name}; the next crewai you open starts in ${s.teamName || 'that team'}. Type /team switch to change now.`);
  }
}
