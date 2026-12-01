import { teamEvents } from '../present.js';
import type { Member } from '../types.js';
import type { EngineCore } from './core.js';

/** Turns team records into entries of the attached chat, and tracks which answers a chat has shown. */
export class ChatLog {
  constructor(private c: EngineCore) {}

  /** Log team events that happened since the chat started (and answers no chat has shown yet). */
  derive(me: Member): void {
    const { state: s, since, d } = this.c;
    const team = s.team;
    // Outcomes of my own questions are shown if no chat has shown them yet, even if they arrived
    // while crewai was closed or before this chat started.
    const seenAt = team ? d.store.settings().answersSeenAt[team.id] : undefined;
    const answersSince = seenAt === undefined ? since : Math.min(since, seenAt + 1);
    const { events, newestAnswer } = teamEvents(s, me, since, answersSince);
    for (const f of events) this.c.log(f.kind, f.who, f.text, f.key, f.at, f.meta);
    if (team && newestAnswer > (seenAt ?? -Infinity)) {
      d.store.updateSettings((cur) => (newestAnswer > (cur.answersSeenAt[team.id] ?? -Infinity)
        ? { answersSeenAt: { ...cur.answersSeenAt, [team.id]: newestAnswer } }
        : {}));
    }
  }

  /** From now on, answers to my questions count as unseen until a chat shows them. */
  startCounting(teamId: string): void {
    const now = this.c.now();
    this.c.d.store.updateSettings((s) => (s.answersSeenAt[teamId] === undefined ? { answersSeenAt: { ...s.answersSeenAt, [teamId]: now } } : {}));
  }

  /** Answers (or declines and failures) to my questions that no chat has shown yet. */
  unseenAnswers(): number {
    const { team, me, requests } = this.c.state;
    if (!team || !me) return 0;
    const seenAt = this.c.d.store.settings().answersSeenAt[team.id] ?? Infinity;
    return requests.filter(
      (r) => r.askerUid === me.uid && (r.status === 'answered' || r.status === 'declined' || r.status === 'failed') && r.updatedAt > seenAt,
    ).length;
  }
}
