// Team actions shared by the chat window and the `crewai` command. Both call these, so an action behaves the
// same way whichever way the person (or their coding agent) asked for it.
import { BackendError, type Backend } from './backend.js';
import { resolveMention } from './commands.js';
import { doneBroadcast } from './present.js';
import type { Member, ReadRequest, Task, TaskStatus } from './types.js';

export type OpsCode =
  | 'no-team' | 'not-configured' | 'not-a-manager' | 'unknown-member' | 'ambiguous-member' | 'invalid-code'
  | 'expired' | 'team-closed' | 'permission-denied' | 'offline' | 'needs-confirmation' | 'needs-name' | 'gone'
  | 'no-agent' | 'wrong-folder' | 'invalid' | 'not-found' | 'conflict' | 'usage';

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
      conflict: 'conflict', unavailable: 'offline',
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
