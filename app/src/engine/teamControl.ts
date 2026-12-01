import { BackendError } from '../backend.js';
import { findMember } from '../ops.js';
import { inviteLine, memberLine } from '../present.js';
import type { EngineCore } from './core.js';
import type { Outcome } from './types.js';

/** Membership: `/team`, `/invite`, removing and promoting people, switching and leaving. */
export class TeamControl {
  constructor(private c: EngineCore) {}

  /** The owner cannot leave a team behind: for them, leaving closes it for everyone. */
  isOwner(): boolean {
    return this.c.state.team?.ownerUid === this.c.d.backend.uid;
  }

  /** Call only after the person confirmed. Returns what to tell them, or null when it did not happen. */
  async leave(): Promise<string | null> {
    const team = this.c.state.team;
    if (!team || this.c.state.inactive || this.c.leaving) return null;
    const owner = this.isOwner();
    this.c.leaving = true;
    try {
      if (owner) await this.c.d.backend.closeTeam(team.id);
      else await this.c.d.backend.leaveTeam(team.id);
    } catch (e) {
      this.c.leaving = false;
      this.c.fail(e, 'Could not leave the team. Try again.');
      return null;
    }
    this.c.d.store.forgetTeam(team.id);
    return owner ? `You closed ${team.name}. It is no longer active for anyone.` : `You left ${team.name}.`;
  }

  async command(sub?: string, target?: string): Promise<Outcome> {
    const { team, me } = this.c.state;
    if (!team || !me) throw new BackendError('unavailable', 'Not connected to a team yet.');
    const backend = this.c.d.backend;
    if (sub === 'invite') {
      this.c.sys(inviteLine(team.name, await backend.createInvite(team.id)));
      return {};
    }
    if (sub === 'remove' || sub === 'promote') {
      if (!target) {
        this.c.sys(`Say who: /team ${sub} @name.`);
        return { keepDraft: true };
      }
      const who = findMember(this.c.view(), target);
      if (sub === 'remove') {
        await backend.removeMember(team.id, who.uid);
        this.c.sys(`Removed ${who.name} from ${team.name}. They can no longer see team messages, tasks or ask questions.`);
      } else {
        await backend.promoteMember(team.id, who.uid);
        this.c.sys(`${who.name} is now a manager and can invite and remove people.`);
      }
      return {};
    }
    if (sub === 'switch') {
      if (target) {
        this.c.sys('Type /team switch on its own. You pick the team on the next screen.');
        return { keepDraft: true };
      }
      return { action: 'switch-team' };
    }
    // Leaving cannot be undone, so the screen asks first and then calls leave().
    if (sub === 'leave') return { action: 'confirm-leave' };
    if (sub) {
      this.c.sys('Use /team, /invite, /leave, /team switch, /team remove @name or /team promote @name.');
      return { keepDraft: true };
    }
    const now = this.c.now();
    const members = this.c.state.members;
    const lines = members.map((m) => memberLine(m, me.uid, now));
    const hint = me.role === 'manager'
      ? '\nType /invite to add someone, /team remove @name to remove someone, /team promote @name to add a manager.'
      : '';
    this.c.sys(`${team.name} · ${members.length} people\n${lines.join('\n')}\nEveryone can assign tasks and ask questions. Only managers invite and remove people.${hint}\nType /team switch to join or create another team without leaving this one.\n${this.isOwner() ? 'Type /leave to close this team for everyone.' : 'Type /leave to leave this team.'}`);
    return {};
  }
}
