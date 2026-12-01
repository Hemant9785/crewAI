// Words shared by the chat window and the `crewai` command, so both describe the same records the same way.
import { repoLabel, sourceLabel } from './answerDetails.js';
import type { EntryKind } from './config.js';
import { ago, clip, formatCode } from './format.js';
import { threadEntries } from './threads.js';
import {
  isOnline,
  type Broadcast,
  type Invite,
  type Member,
  type MyTeam,
  type ReadRequest,
  type Task,
  type TaskStatus,
  type Thread,
} from './types.js';

/** Past-tense words for a status change ("Priya started T-4"). */
export const STATUS_WORD: Record<TaskStatus, string> = {
  todo: 'not started', in_progress: 'started', done: 'done', cancelled: 'cancelled', needs_help: 'needs help',
};

/** What a task currently is ("T-4 · Priya · in progress · …"). */
export const STATUS_LABEL: Record<TaskStatus, string> = {
  todo: 'to do', in_progress: 'in progress', done: 'done', cancelled: 'cancelled', needs_help: 'needs help',
};

export function taskLine(t: Task, meUid?: string): string {
  const who = t.assigneeUid === meUid ? 'you' : t.assigneeName;
  return `T-${t.num} · ${who} · ${STATUS_LABEL[t.status]} · ${clip(t.text, 160)}${t.note ? ` (${clip(t.note, 80)})` : ''}`;
}

export function doneBroadcast(t: Task, byName: string): string {
  return `✓ T-${t.num} done by ${byName}: ${clip(t.text, 120)}`;
}

export function inviteLine(teamName: string, inv: Invite): string {
  return `Invite code ${formatCode(inv.code)} for ${teamName}. It works once and expires in 10 minutes.`;
}

export function memberLine(m: Member, meUid: string, now: number): string {
  const dot = isOnline(m, now) ? '●' : '○';
  const who = m.uid === meUid ? `${m.name} (you)` : m.name;
  const detail = isOnline(m, now)
    ? `${m.agent ?? 'no agent'}${m.project ? ` · ${m.project}` : ''}`
    : `away ${ago(m.lastSeen, now).replace(' ago', '')}`;
  return ` ${dot} ${who.padEnd(18)} ${m.role.padEnd(8)} ${detail}`;
}

export function teamLine(t: MyTeam, ownerUid: string, current: boolean): string {
  const role = t.team.closedAt !== undefined ? 'closed' : t.team.ownerUid === ownerUid ? 'owner' : (t.role ?? 'member');
  return `${current ? '▸' : ' '} ${t.team.name.padEnd(20)} ${role.padEnd(8)}${t.name ? ` as ${t.name}` : ''}`;
}

/** "Priya's codex" for an answer, with where it came from. */
export function answerHeader(r: ReadRequest): { who: string; meta: string } {
  const d = r.details;
  const where = [`answered from ${r.targetName}'s laptop`, repoLabel(d?.repo ?? null), d?.confidence ? `${d.confidence} confidence` : '']
    .filter(Boolean).join(' · ');
  return { who: `${r.targetName}'s ${r.agent || 'agent'}${r.turn > 1 ? ` · follow-up ${r.turn - 1}` : ''}`, meta: where };
}

/** The lines under an answer: where it came from, the files it rests on, what was declined, what to ask next. */
export function answerMeta(r: ReadRequest): string {
  const d = r.details;
  const lines = [answerHeader(r).meta];
  if (d?.sources.length) lines.push(`Sources: ${d.sources.map(sourceLabel).join(', ')}`);
  if (d?.notFound.length) lines.push(`Not in this repository: ${d.notFound.join(' · ')}`);
  if (d?.refusals.length) lines.push(`Declined: ${d.refusals.join(' · ')}`);
  if (d?.followUps.length) lines.push(`Follow up: /more @${r.targetName} ${d.followUps[0]}`);
  return lines.join('\n');
}

/** "via Claude Code" for things done through the `crewai` command. */
export function viaLabel(via: string): string {
  return via ? `via ${via}` : '';
}

export interface TeamEvent {
  at: number;
  kind: EntryKind;
  who: string;
  text: string;
  key: string;
  meta?: string;
}

export interface TeamData {
  members: Member[];
  broadcasts: Broadcast[];
  tasks: Task[];
  requests: ReadRequest[];
  threads: Thread[];
}

/**
 * Team events for one person since a time, oldest first: joins, broadcasts, their tasks, their private
 * conversations and the outcomes of their questions. The chat feed and `crewai feed` both use this.
 * `answersSince` lets answers that no chat has shown yet come through even when they are older than `since`.
 */
export function teamEvents(d: TeamData, me: Member, since: number, answersSince = since): { events: TeamEvent[]; newestAnswer: number } {
  let newestAnswer = -Infinity;
  const fresh: TeamEvent[] = [];
  for (const m of d.members) {
    if (m.uid !== me.uid && m.joinedAt >= since) fresh.push({ at: m.joinedAt, kind: 'system', who: '', text: `${m.name} joined the team.`, key: `m:${m.uid}` });
  }
  for (const b of d.broadcasts) {
    if (b.createdAt >= since) {
      fresh.push({ at: b.createdAt, kind: 'broadcast', who: b.fromUid === me.uid ? 'you' : b.fromName, text: b.text, key: `b:${b.id}` });
    }
  }
  for (const t of d.tasks) {
    const involved = t.assigneeUid === me.uid || t.assignerUid === me.uid;
    if (!involved) continue;
    if (t.createdAt >= since) {
      const text = t.assigneeUid === me.uid
        ? `${t.assignerUid === me.uid ? 'You' : t.assignerName} assigned you T-${t.num}: ${t.text}`
        : `You assigned T-${t.num} to ${t.assigneeName}: ${t.text}`;
      fresh.push({ at: t.createdAt, kind: 'task', who: '', text, key: `tc:${t.id}` });
    }
    if (t.updatedAt >= since && (t.status === 'in_progress' || t.status === 'needs_help' || t.status === 'cancelled')) {
      const who = t.assigneeUid === me.uid ? 'You' : t.assigneeName;
      fresh.push({
        at: t.updatedAt, kind: 'task', who: '',
        // The time is part of the key so a status that comes back later (started again) is shown again.
        text: `${who} ${STATUS_WORD[t.status]} T-${t.num}${t.note ? ` — ${t.note}` : ''}`, key: `ts:${t.id}:${t.status}:${t.updatedAt}`,
      });
    }
  }
  for (const t of threadEntries(d.threads, me.uid, since)) fresh.push(t);
  for (const r of d.requests) {
    if (r.askerUid === me.uid) {
      const outcome = r.status === 'answered' || r.status === 'declined' || r.status === 'failed';
      if (outcome && r.updatedAt >= answersSince) newestAnswer = Math.max(newestAnswer, r.updatedAt);
      if (r.status === 'answered' && r.updatedAt >= answersSince) {
        const h = answerHeader(r);
        fresh.push({ at: r.updatedAt, kind: 'agent', who: h.who, text: r.answer, key: `ra:${r.id}`, meta: answerMeta(r) });
      } else if (r.status === 'declined' && r.updatedAt >= answersSince) {
        fresh.push({ at: r.updatedAt, kind: 'system', who: '', text: `${r.targetName} declined your question.`, key: `rd:${r.id}` });
      } else if (r.status === 'failed' && r.updatedAt >= answersSince) {
        fresh.push({
          at: r.updatedAt, kind: 'system', who: '',
          text: `${r.targetName}'s agent couldn't answer${r.error ? `: ${r.error}` : '.'}`, key: `rf:${r.id}`,
        });
      }
    } else if (r.movedFrom.includes(me.uid) && r.targetUid !== me.uid && r.updatedAt >= since) {
      fresh.push({
        at: r.updatedAt, kind: 'system', who: '',
        text: `${r.askerName}'s question was already handled by ${r.targetName}.`, key: `rm:${r.id}`,
      });
    } else if (r.targetUid === me.uid && r.status === 'cancelled' && r.updatedAt >= since) {
      fresh.push({ at: r.updatedAt, kind: 'system', who: '', text: `${r.askerName} cancelled their question.`, key: `rc:${r.id}` });
    }
  }
  fresh.sort((a, b) => a.at - b.at);
  return { events: fresh, newestAnswer };
}
