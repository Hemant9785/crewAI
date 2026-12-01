import { BackendError } from '../backend.js';
import { startFollowup, startReview, unreadThreads } from '../threads.js';
import type { Thread, ThreadMessage, ThreadStatus, Verdict } from '../types.js';
import type { EngineCore } from './core.js';

const message = (e: unknown, fallback: string) => (e instanceof BackendError ? e.message : fallback);

/** Private conversations: follow-ups on tasks and pull request reviews. */
export class Conversations {
  constructor(private c: EngineCore) {}

  followup(p: { taskNum: number; recipients: string[]; text: string }): Promise<string> {
    return startFollowup(this.c.view(), p);
  }

  review(p: { url: string; reviewers: string[]; text: string }): Promise<string> {
    return startReview(this.c.view(), p);
  }

  /** Start a follow-up about a task from the task view. Returns what to show: a confirmation or an error. */
  async followUpOnTask(taskNum: number, text: string, recipients: string[] = []): Promise<string> {
    try {
      return await this.followup({ taskNum, recipients, text });
    } catch (e) {
      return message(e, 'Could not send that. Try again.');
    }
  }

  /** Conversations with something new for me. */
  unread(): Thread[] {
    const me = this.c.state.me;
    return me ? unreadThreads(this.c.state.threads, me.uid, this.c.d.store.settings().threadsSeen) : [];
  }

  /** Call when a conversation is opened or read, so it stops counting as new. */
  markSeen(threadId: string): void {
    const t = this.c.state.threads.find((x) => x.id === threadId);
    if (!t) return;
    const seen = { ...this.c.d.store.settings().threadsSeen };
    if ((seen[threadId] ?? 0) >= t.updatedAt) return;
    seen[threadId] = t.updatedAt;
    const keep = Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, 300);
    this.c.d.store.saveSettings({ threadsSeen: Object.fromEntries(keep) });
    this.c.emit({});
  }

  /** Returns an error message, or null when it was sent. */
  async reply(threadId: string, text: string, verdict?: Verdict): Promise<string | null> {
    const team = this.c.state.team;
    if (!team) return 'Not connected to a team yet.';
    try {
      await this.c.d.backend.postMessage(team.id, threadId, { text, verdict });
      return null;
    } catch (e) {
      return message(e, 'Could not send that. Try again.');
    }
  }

  /** Returns an error message, or null when it changed. */
  async setStatus(threadId: string, status: ThreadStatus): Promise<string | null> {
    const team = this.c.state.team;
    if (!team) return 'Not connected to a team yet.';
    try {
      await this.c.d.backend.setThreadStatus(team.id, threadId, status);
      return null;
    } catch (e) {
      return message(e, 'Could not change that. Try again.');
    }
  }

  subscribeMessages(threadId: string, cb: (m: ThreadMessage[]) => void): () => void {
    const team = this.c.state.team;
    return team ? this.c.d.backend.subscribeMessages(team.id, threadId, cb) : () => {};
  }
}
