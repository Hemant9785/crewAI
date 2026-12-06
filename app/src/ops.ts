// Team actions shared by the chat window and the `crewai` command. Both call these, so an action behaves the
// same way whichever way the person (or their coding agent) asked for it.
import { BackendError, type Backend } from './backend.js';
import { resolveMention } from './commands.js';
import { doneBroadcast } from './present.js';
import { CONVERSATION_MS, conversationOf, LIMITS, type Member, type ReadRequest, type Task, type TaskStatus } from './types.js';

export type OpsCode =
  | 'no-team' | 'not-configured' | 'not-a-manager' | 'unknown-member' | 'ambiguous-member' | 'invalid-code'
  | 'expired' | 'team-closed' | 'permission-denied' | 'offline' | 'needs-confirmation' | 'needs-name' | 'gone'
  | 'no-agent' | 'wrong-folder' | 'invalid' | 'not-found' | 'conflict' | 'usage' | 'limit' | 'not-signed-in';

export class OpsError extends Error {
  constructor(public readonly code: OpsCode, message: string) {
    super(message);
  }
}

/** Map a team-service error to an action error with the same message. */
export function toOpsError(e: unknown): OpsError {
  if (e instanceof OpsError) return e;
  if (e instanceof BackendError) {
    const map: Record<BackendError['code'], OpsCode> = {
      'permission-denied': 'permission-denied', 'not-found': 'not-found', invalid: 'invalid', expired: 'expired',
      conflict: 'conflict', unavailable: 'offline', limit: 'limit',
    };
    return new OpsError(map[e.code], e.message);
  }
  return new OpsError('offline', e instanceof Error ? e.message : 'Something went wrong. Try again.');
}

/** What an action needs to know about the team. The window has it live; the command loads it once. */
export interface TeamView {
  backend: Backend;
  teamId: string;
  me: Member;
  members: Member[];
  tasks: Task[];
}

export function findMember(view: Pick<TeamView, 'members'>, name: string): Member {
  const r = resolveMention(name.replace(/^@/, ''), view.members);
  if ('member' in r) return r.member;
  const ambiguous = r.error.startsWith('More than one') || r.error.includes(' could be ');
  throw new OpsError(ambiguous ? 'ambiguous-member' : 'unknown-member', r.error);
}

/** "T-4", "t4", "#4" or "4". */
export function findTask(view: Pick<TeamView, 'tasks'>, ref: string): Task {
  const m = /^#?(?:T-?)?(\d+)$/i.exec(ref.trim());
  const t = m ? view.tasks.find((x) => x.num === Number(m[1])) : undefined;
  if (!t) throw new OpsError('not-found', m ? `There is no task T-${m[1]}.` : `"${ref}" is not a task number. Use T-4.`);
  return t;
}

export async function assignTasks(view: TeamView, names: string[], text: string): Promise<Task[]> {
  const people = names.map((n) => findMember(view, n));
  return view.backend.createTasks(view.teamId, people.map((m) => ({ assigneeUid: m.uid, assigneeName: m.name, text })));
}

/** Change a task's status. Marking it done also tells the whole team. Returns false when nothing changed. */
export async function changeTask(view: TeamView, task: Task, status: TaskStatus, note?: string): Promise<boolean> {
  if (task.status === status && note === undefined) return false;
  await view.backend.updateTask(view.teamId, task.id, { status, note });
  if (status === 'done' && task.status !== 'done') {
    await view.backend.sendBroadcast(view.teamId, doneBroadcast(task, view.me.name));
  }
  return true;
}

export async function askTeammate(view: TeamView, name: string, question: string): Promise<ReadRequest> {
  const m = findMember(view, name);
  if (m.uid === view.me.uid) throw new OpsError('invalid', "That's you. Ask your own agent directly.");
  return view.backend.createRequest(view.teamId, { targetUid: m.uid, targetName: m.name, question });
}

/**
 * The answered question a follow-up continues: my latest answer from a teammate (that teammate, when named),
 * within a day. Refuses while an earlier follow-up in that conversation is still open, and after the turn limit.
 */
export function followUpParent(view: Pick<TeamView, 'members' | 'me'>, requests: ReadRequest[], now: number, target?: string): ReadRequest {
  const who = target ? findMember(view, target) : null;
  if (who && who.uid === view.me.uid) throw new OpsError('invalid', "That's you. Ask your own agent directly.");
  const answered = requests
    .filter((r) => r.askerUid === view.me.uid && r.status === 'answered' && (!who || r.targetUid === who.uid) && now - r.updatedAt < CONVERSATION_MS)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const parent = answered[0];
  if (!parent) {
    throw new OpsError('not-found', who
      ? `No answer from ${who.name} in the last day to follow up. Ask with /read @${who.name} question.`
      : 'No answer in the last day to follow up. Ask with /read @name question.');
  }
  const conversation = conversationOf(parent);
  const open = requests.find((r) => conversationOf(r) === conversation && r.askerUid === view.me.uid && (r.status === 'pending' || r.status === 'running'));
  if (open) throw new OpsError('conflict', `Your last follow-up to ${open.targetName} is still open. Wait for it, or cancel it first.`);
  const last = requests.filter((r) => conversationOf(r) === conversation).reduce((m, r) => Math.max(m, r.turn), 0);
  if (last >= LIMITS.turns) throw new OpsError('invalid', `That conversation has reached ${LIMITS.turns} questions. Start a new one with /read @${parent.targetName}.`);
  // Follow the latest answered turn, so turns stay in order.
  return requests
    .filter((r) => conversationOf(r) === conversation && r.status === 'answered')
    .sort((a, b) => b.turn - a.turn)[0] ?? parent;
}

/** Ask the same teammate's agent a follow-up, as the next turn of that conversation. */
export async function followUp(view: TeamView, parent: ReadRequest, question: string): Promise<ReadRequest> {
  return view.backend.createRequest(view.teamId, { targetUid: parent.targetUid, targetName: parent.targetName, question, parentId: parent.id });
}
