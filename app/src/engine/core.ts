import { BackendError, type Unsubscribe } from '../backend.js';
import { appendEntry, type EntryKind, type Session } from '../config.js';
import type { TeamView } from '../ops.js';
import type { EngineDeps, EngineState } from './types.js';

/**
 * State and plumbing shared by the engine's parts: the current state, change notification, the chat log
 * of the attached session, and the clock. Each part reads and writes through this, never through another
 * part's fields.
 */
export class EngineCore {
  private s: EngineState;
  private listeners = new Set<() => void>();
  private counter = 0;
  session: Session | null = null;
  /** Team events from before this time are not replayed into the session. */
  since = 0;
  /** Set once the engine stops or the team closes: nothing more is answered or written. */
  stopped = false;
  /** Set while this person is leaving, so the close of their own team is not shown as "closed by the owner". */
  leaving = false;
  /** Re-derives entries, incoming work and cards from the current state. Wired by the engine. */
  recompute: () => void = () => {};
  /** Reports presence. Wired by the engine. */
  heartbeat: () => Promise<void> = async () => {};

  constructor(readonly d: EngineDeps) {
    this.s = {
      ready: false, team: null, me: null, members: [], tasks: [], broadcasts: [], requests: [], threads: [], entries: [],
      agent: null, available: [], pref: d.store.settings().agent, attention: [], busy: '', now: this.now(), error: '',
      responder: false, inactive: false, loaded: false,
    };
  }

  get state(): EngineState {
    return this.s;
  }

  /** Server time (estimated). Event times come from the server, so compare against this, not the local clock. */
  now(): number {
    return this.d.now?.() ?? this.d.backend.serverNow();
  }

  subscribe(fn: () => void): Unsubscribe {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Change state without telling listeners (the next emit carries it). */
  set(patch: Partial<EngineState>): void {
    this.s = { ...this.s, ...patch };
  }

  /** Change state and tell listeners. */
  emit(patch: Partial<EngineState> = {}): void {
    this.s = { ...this.s, ...patch, now: this.now() };
    for (const l of [...this.listeners]) l();
  }

  // ───────────────────────── chat log

  log(kind: EntryKind, who: string, text: string, key: string, at = this.now(), meta?: string): void {
    const sess = this.session;
    if (!sess) return;
    const e = appendEntry(sess, { key, at, kind, who, text, meta });
    if (!e) return;
    this.d.store.saveSession(sess);
    this.emit({ entries: [...sess.entries] });
  }

  /** A line from crewai itself. */
  sys(text: string): void {
    this.log('system', '', text, `s:${this.now()}:${++this.counter}`);
  }

  /** What the person typed, as it appears in the chat. */
  echo(text: string): void {
    this.log('you', 'you', text, `u:${this.now()}:${++this.counter}`);
  }

  /** A unique key for an entry logged at this moment. */
  key(prefix: string): string {
    return `${prefix}:${this.now()}:${++this.counter}`;
  }

  /** Puts a failure in the chat in words the person can act on. */
  fail(e: unknown, fallback: string): void {
    this.sys(e instanceof BackendError ? e.message : fallback);
  }

  // ───────────────────────── team

  /** The team as the shared actions see it. */
  view(): TeamView {
    const { team, me, members, tasks } = this.s;
    if (!team || !me) throw new BackendError('unavailable', 'Not connected to a team yet.');
    return { backend: this.d.backend, teamId: team.id, me, members, tasks };
  }
}
