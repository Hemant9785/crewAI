import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { SavedSession } from './login.js';
import type { AgentPref } from './types.js';

/** A team this device switched away from while staying a member. */
export interface PastTeam {
  teamId: string;
  teamName: string;
  displayName: string;
}

export interface Settings {
  displayName: string;
  teamId: string;
  teamName: string;
  agent: AgentPref;
  /** Newest first. Needed to get back: an invite code cannot add someone who is already a member. */
  pastTeams: PastTeam[];
  /** Per team: uid -> time (local ms) until which that person's questions run without asking. */
  allowUntil: Record<string, Record<string, number>>;
  /** Per team: server time of the newest answer to my questions already shown in a chat. */
  answersSeenAt: Record<string, number>;
  /** Thread id -> time of the latest activity I have looked at. Kept to the newest few hundred. */
  threadsSeen: Record<string, number>;
  /** Per team: server time up to which `crewai feed` (used by coding agents) has reported. Separate from the chat. */
  cliSeenAt: Record<string, number>;
  /** The account (Firebase uid) the team settings above belong to. Signing in as someone else starts fresh. */
  accountUid: string;
}

/** Something done through the `crewai` command (usually by a coding agent), shown in that folder's chat. */
export interface JournalLine {
  key: string;
  at: number;
  teamId: string;
  text: string;
  /** Who ran it, for example "Claude Code". */
  via: string;
}

/** An approval decided through the `crewai` command, for the open window to carry out. */
export interface ApprovalLine {
  requestId: string;
  teamId: string;
  choice: 'once' | 'always' | 'decline';
  /** Local time it was written. Old lines are ignored. */
  at: number;
  via: string;
}

/** How long "Always allow" lasts before the owner is asked again. */
export const ALLOW_DAYS = 7;
const ALLOW_MS = ALLOW_DAYS * 86_400_000;

export interface Identity {
  email: string;
  password: string;
}

export type EntryKind = 'you' | 'agent' | 'broadcast' | 'task' | 'thread' | 'system' | 'question';

export interface Entry {
  id: string;
  /** Dedupe key so reconnecting or resuming never repeats an event. */
  key: string;
  at: number;
  kind: EntryKind;
  who: string;
  text: string;
  /** Small dim footer, for example where an answer came from. */
  meta?: string;
}

export interface Session {
  id: string;
  folder: string;
  startedAt: number;
  updatedAt: number;
  title: string;
  entries: Entry[];
  /**
   * Newest time among entries trimmed off the front of the log. Events at or before it are never
   * added again, so a long chat does not replay old events after trimming.
   */
  floor?: number;
}

export interface SessionSummary {
  id: string;
  updatedAt: number;
  title: string;
  count: number;
}

const MAX_PAST_TEAMS = 8;

const DEFAULTS: Settings = { displayName: '', teamId: '', teamName: '', agent: 'auto', pastTeams: [], allowUntil: {}, answersSeenAt: {}, threadsSeen: {}, cliSeenAt: {}, accountUid: '' };
const MAX_JOURNAL = 500;
const MAX_APPROVALS = 50;
/** Agent sessions behind conversations are resumed for a day, then forgotten. */
const AGENT_SESSION_MS = 86_400_000;

function writeJson(path: string, data: unknown, mode?: number): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  renameSync(tmp, path);
  if (mode !== undefined) {
    try {
      chmodSync(path, mode);
    } catch {
      /* not supported on this filesystem */
    }
  }
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function folderKey(folder: string): string {
  const norm = resolve(folder);
  const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
  return createHash('sha1').update(key).digest('hex').slice(0, 12);
}

export class LocalStore {
  readonly dir: string;
  constructor(dir: string = process.env.CREWAI_HOME ?? join(homedir(), '.crewai')) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  settings(): Settings {
    const raw = readJson<Partial<Settings> & { alwaysAllow?: Record<string, string[]> }>(join(this.dir, 'settings.json')) ?? {};
    const { alwaysAllow, ...rest } = raw;
    const s: Settings = { ...DEFAULTS, ...rest, allowUntil: { ...(rest.allowUntil ?? {}) }, answersSeenAt: { ...(rest.answersSeenAt ?? {}) }, threadsSeen: { ...(rest.threadsSeen ?? {}) }, cliSeenAt: { ...(rest.cliSeenAt ?? {}) } };
    // Older versions kept "always allow" forever. Carry those over with the normal time limit.
    if (alwaysAllow) {
      const until = Date.now() + ALLOW_MS;
      for (const [team, uids] of Object.entries(alwaysAllow)) {
        s.allowUntil[team] = { ...Object.fromEntries(uids.map((u) => [u, until])), ...(s.allowUntil[team] ?? {}) };
      }
      writeJson(join(this.dir, 'settings.json'), s);
    }
    return s;
  }
  saveSettings(patch: Partial<Settings>): Settings {
    return this.updateSettings(() => patch);
  }

  /**
   * Read, change and write settings while holding a lock, so the chat window and a `crewai` command run by an
   * agent cannot overwrite each other's changes.
   */
  updateSettings(change: (current: Settings) => Partial<Settings>): Settings {
    return this.withLock('settings.lock', () => {
      const cur = this.settings();
      const next = { ...cur, ...change(cur) };
      writeJson(join(this.dir, 'settings.json'), next);
      return next;
    });
  }

  /** A short cross-process lock. A lock older than five seconds was left by a crashed process and is taken over. */
  private withLock<T>(name: string, fn: () => T): T {
    const path = join(this.dir, name);
    const deadline = Date.now() + 2000;
    for (;;) {
      try {
        writeFileSync(path, String(process.pid), { flag: 'wx' });
        break;
      } catch {
        let stale = false;
        try {
          stale = Date.now() - statSync(path).mtimeMs > 5000;
        } catch {
          continue; // released in between
        }
        if (stale || Date.now() > deadline) {
          rmSync(path, { force: true });
          continue;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try {
      return fn();
    } finally {
      rmSync(path, { force: true });
    }
  }

  private appendLines<T>(file: string, line: T, max: number): void {
    this.withLock(`${basename(file)}.lock`, () => {
      const kept = this.readLines<T>(file).slice(-(max - 1));
      kept.push(line);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${kept.map((l) => JSON.stringify(l)).join('\n')}\n`);
      renameSync(tmp, file);
    });
  }

  private readLines<T>(file: string): T[] {
    let raw = '';
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const out: T[] = [];
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue;
      try {
        const v = JSON.parse(l) as unknown;
        if (v && typeof v === 'object') out.push(v as T);
      } catch {
        /* skip a damaged line */
      }
    }
    return out;
  }

  /** Record something done through the `crewai` command so that folder's chat shows it. */
  appendJournal(folder: string, line: JournalLine): void {
    this.appendLines(join(this.sessionsDir(folder), 'journal.jsonl'), line, MAX_JOURNAL);
  }
  readJournal(folder: string): JournalLine[] {
    return this.readLines<JournalLine>(join(this.sessionsDir(folder), 'journal.jsonl')).filter(
      (l) => typeof l.key === 'string' && typeof l.at === 'number' && typeof l.teamId === 'string'
        && typeof l.text === 'string' && typeof l.via === 'string',
    );
  }

  /** Hand an approval to the open window, which holds the responder lock. */
  appendApproval(line: ApprovalLine): void {
    this.appendLines(join(this.dir, 'approvals.jsonl'), line, MAX_APPROVALS);
  }
  readApprovals(): ApprovalLine[] {
    return this.readLines<ApprovalLine>(join(this.dir, 'approvals.jsonl')).filter(
      (l) => typeof l.requestId === 'string' && typeof l.teamId === 'string' && typeof l.at === 'number'
        && typeof l.via === 'string' && (l.choice === 'once' || l.choice === 'always' || l.choice === 'decline'),
    );
  }
  /** Changes whenever an approval is added; cheap to poll. */
  approvalsStamp(): number {
    try {
      return statSync(join(this.dir, 'approvals.jsonl')).mtimeMs;
    } catch {
      return 0;
    }
  }

  /**
   * Which agent session answered a conversation, so a follow-up can resume it. Kept on this laptop only and
   * forgotten after a day.
   */
  agentSession(conversationId: string, agent: string, now = Date.now()): string {
    const all = readJson<Record<string, { agent: string; id: string; at: number }>>(join(this.dir, 'agent-sessions.json')) ?? {};
    const s = all[conversationId];
    return s && s.agent === agent && now - s.at < AGENT_SESSION_MS && typeof s.id === 'string' ? s.id : '';
  }
  saveAgentSession(conversationId: string, agent: string, id: string, now = Date.now()): void {
    if (!id) return;
    const file = join(this.dir, 'agent-sessions.json');
    const all = readJson<Record<string, { agent: string; id: string; at: number }>>(file) ?? {};
    all[conversationId] = { agent, id, at: now };
    const keep = Object.entries(all).filter(([, v]) => now - v.at < AGENT_SESSION_MS).sort((a, b) => b[1].at - a[1].at).slice(0, 200);
    writeJson(file, Object.fromEntries(keep), 0o600);
  }

  isAlwaysAllowed(teamId: string, uid: string, now = Date.now()): boolean {
    return (this.settings().allowUntil[teamId]?.[uid] ?? 0) > now;
  }
  allowAlways(teamId: string, uid: string, now = Date.now()): void {
    this.updateSettings((s) => ({ allowUntil: { ...s.allowUntil, [teamId]: { ...(s.allowUntil[teamId] ?? {}), [uid]: now + ALLOW_MS } } }));
  }
  /** Set the current team aside without leaving it, so the next screen can join or create another. */
  switchAwayFromTeam(): void {
    this.updateSettings((s) => {
      if (!s.teamId) return {};
      const current = { teamId: s.teamId, teamName: s.teamName, displayName: s.displayName };
      return {
        teamId: '', teamName: '',
        pastTeams: [current, ...s.pastTeams.filter((t) => t.teamId !== s.teamId)].slice(0, MAX_PAST_TEAMS),
      };
    });
  }

  /** Make a team the current one (joined, created or returned to). */
  useTeam(teamId: string, teamName: string, displayName: string): void {
    this.updateSettings((s) => ({ teamId, teamName, displayName, pastTeams: s.pastTeams.filter((t) => t.teamId !== teamId) }));
  }

  forgetPastTeam(teamId: string): void {
    this.updateSettings((s) => ({ pastTeams: s.pastTeams.filter((t) => t.teamId !== teamId) }));
  }

  /** Forget everything tied to a team (after leaving it). */
  forgetTeam(teamId: string): void {
    this.updateSettings((s) => {
      const allowUntil = { ...s.allowUntil };
      const answersSeenAt = { ...s.answersSeenAt };
      const cliSeenAt = { ...s.cliSeenAt };
      delete allowUntil[teamId];
      delete answersSeenAt[teamId];
      delete cliSeenAt[teamId];
      const pastTeams = s.pastTeams.filter((t) => t.teamId !== teamId);
      return { allowUntil, answersSeenAt, cliSeenAt, pastTeams, ...(s.teamId === teamId ? { teamId: '', teamName: '' } : {}) };
    });
  }

  /**
   * Only one crewai window per laptop answers teammates' questions (they all share one account).
   * Returns true when this window holds the lock. A lock left by a process that has exited is taken over.
   */
  /** True while another live process (normally an open crewai window) answers teammates' questions. */
  responderHeld(): boolean {
    const cur = readJson<{ pid: number }>(join(this.dir, 'responder.lock'));
    return !!cur && processAlive(cur.pid);
  }

  claimResponder(token: string): boolean {
    const path = join(this.dir, 'responder.lock');
    const mine = JSON.stringify({ pid: process.pid, token });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(path, mine, { flag: 'wx' });
        return true;
      } catch {
        const cur = readJson<{ pid: number; token: string }>(path);
        if (cur?.token === token) return true;
        if (cur && processAlive(cur.pid)) return false;
        try {
          rmSync(path, { force: true });
        } catch {
          return false;
        }
      }
    }
    return false;
  }
  releaseResponder(token: string): void {
    const path = join(this.dir, 'responder.lock');
    if (readJson<{ token: string }>(path)?.token === token) {
      try {
        rmSync(path, { force: true });
      } catch {
        /* already gone */
      }
    }
  }

  /** The saved browser sign-in (crewai login), or null when signed out. */
  savedSignIn(): SavedSession | null {
    const s = readJson<SavedSession>(join(this.dir, 'session.json'));
    return s && typeof s.session === 'string' && /^cs_[A-Za-z0-9_-]{43}$/.test(s.session) && typeof s.uid === 'string'
      ? { session: s.session, uid: s.uid, email: String(s.email ?? ''), name: String(s.name ?? ''), savedAt: Number(s.savedAt ?? 0) }
      : null;
  }
  /** Readable only by this user. It lets crewai sign in as this person until `crewai logout`. */
  saveSignIn(s: SavedSession): void {
    writeJson(join(this.dir, 'session.json'), s, 0o600);
  }
  clearSignIn(): void {
    rmSync(join(this.dir, 'session.json'), { force: true });
  }

  /**
   * Called after every sign-in. Team settings belong to one account: when a different account signs in (or the
   * first time after the hidden per-laptop accounts of older versions), they start fresh. Returns true when reset.
   */
  useAccount(uid: string): boolean {
    let reset = false;
    this.updateSettings((s) => {
      if (s.accountUid === uid) return {};
      reset = !!(s.teamId || s.pastTeams.length);
      return { accountUid: uid, teamId: '', teamName: '', pastTeams: [], allowUntil: {}, answersSeenAt: {}, threadsSeen: {}, cliSeenAt: {} };
    });
    return reset;
  }

  /**
   * A per-laptop account with generated credentials. Used only with the local emulators (development and tests);
   * real sign-in is `crewai login` (browser, Google or GitHub).
   */
  identity(): Identity {
    const path = join(this.dir, 'identity.json');
    const existing = readJson<Identity>(path);
    if (existing?.email && existing.password) return existing;
    const id: Identity = {
      email: `device-${randomBytes(8).toString('hex')}@crewai.invalid`,
      password: randomBytes(24).toString('base64url'),
    };
    writeJson(path, id, 0o600);
    return id;
  }

  private sessionsDir(folder: string): string {
    const d = join(this.dir, 'sessions', folderKey(folder));
    mkdirSync(d, { recursive: true });
    return d;
  }

  newSession(folder: string, now = Date.now()): Session {
    const s: Session = {
      id: `${now.toString(36)}-${randomBytes(3).toString('hex')}`,
      folder: resolve(folder), startedAt: now, updatedAt: now, title: 'New chat', entries: [],
    };
    this.saveSession(s);
    return s;
  }

  saveSession(s: Session): void {
    writeJson(join(this.sessionsDir(s.folder), `${s.id}.json`), s);
  }

  loadSession(folder: string, id: string): Session | null {
    if (!/^[\w-]+$/.test(id)) return null;
    return readJson<Session>(join(this.sessionsDir(folder), `${id}.json`));
  }

  listSessions(folder: string): SessionSummary[] {
    const d = this.sessionsDir(folder);
    const out: SessionSummary[] = [];
    for (const f of readdirSync(d)) {
      if (!f.endsWith('.json')) continue;
      const s = readJson<Session>(join(d, f));
      if (s && s.entries.length > 0) {
        out.push({ id: s.id, updatedAt: s.updatedAt, title: s.title, count: s.entries.length });
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  hasFile(name: string): boolean {
    return existsSync(join(this.dir, name));
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const MAX_ENTRIES = 500;

/** Append without duplicates (by key) and keep the log bounded. */
export function appendEntry(s: Session, e: Omit<Entry, 'id'>, max = MAX_ENTRIES): Entry | null {
  if (s.entries.some((x) => x.key === e.key)) return null;
  // Anything at or before the newest trimmed entry was already shown once; never add it again.
  if (s.floor !== undefined && e.at <= s.floor) return null;
  const entry: Entry = { ...e, id: randomBytes(5).toString('hex') };
  s.entries.push(entry);
  if (s.entries.length > max) {
    const gone = s.entries.splice(0, s.entries.length - max);
    s.floor = Math.max(s.floor ?? -Infinity, ...gone.map((g) => g.at));
  }
  s.updatedAt = Math.max(s.updatedAt, e.at);
  if (s.title === 'New chat' && (e.kind === 'you' || e.kind === 'question')) s.title = e.text.slice(0, 60);
  return entry;
}
