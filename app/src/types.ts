export type Role = 'manager' | 'member';
export type AgentName = 'codex' | 'claude';
export type AgentPref = AgentName | 'auto';

export interface Team {
  id: string;
  name: string;
  ownerUid: string;
  createdAt: number;
  /** Set once the owner closes the team. A closed team never opens again. */
  closedAt?: number;
}

/** A team I belong to, as listed by the team service. `role` and `name` are unknown once a team is closed. */
export interface MyTeam {
  team: Team;
  role: Role | null;
  name: string;
}

export interface Member {
  uid: string;
  name: string;
  role: Role;
  lastSeen: number;
  agent: AgentName | null;
  project: string;
  joinedAt: number;
}

export interface Invite {
  code: string;
  teamId: string;
  expiresAt: number;
}

export interface Broadcast {
  id: string;
  fromUid: string;
  fromName: string;
  text: string;
  createdAt: number;
}

export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled' | 'needs_help';

export interface Task {
  id: string;
  num: number;
  assigneeUid: string;
  assigneeName: string;
  assignerUid: string;
  assignerName: string;
  text: string;
  status: TaskStatus;
  note: string;
  createdAt: number;
  updatedAt: number;
}

export type RequestStatus = 'pending' | 'running' | 'answered' | 'declined' | 'cancelled' | 'failed';

/** A file the answering agent relied on. */
export interface AnswerSource {
  path: string;
  /** For example "42-60"; may be empty. */
  lines: string;
  why: string;
}

/** Where an answer came from, computed on the owner's laptop by crewai (not by the agent). */
export interface AnswerRepo {
  name: string;
  branch: string;
  commit: string;
  /** Number of files with uncommitted changes; -1 when unknown. */
  dirty: number;
}

/** The structured part of an answer. Every field is bounded; see LIMITS and the rules. */
export interface AnswerDetails {
  sources: AnswerSource[];
  confidence: '' | 'high' | 'medium' | 'low';
  notFound: string[];
  followUps: string[];
  refusals: string[];
  repo: AnswerRepo | null;
}

export interface ReadRequest {
  id: string;
  askerUid: string;
  askerName: string;
  targetUid: string;
  targetName: string;
  question: string;
  status: RequestStatus;
  answer: string;
  agent: string;
  error: string;
  movedFrom: string[];
  createdAt: number;
  updatedAt: number;
  /** The question this follows up, or '' for the first question of a conversation. */
  parentId: string;
  /** The first question's id for follow-ups; '' on the first question (its own id is the conversation). */
  conversationId: string;
  /** 1 for the first question, then 2, 3 … up to LIMITS.turns. */
  turn: number;
  /** Sources, confidence and the rest; null for answers from older versions or unstructured answers. */
  details: AnswerDetails | null;
}

/** The conversation a question belongs to. */
export const conversationOf = (r: Pick<ReadRequest, 'id' | 'conversationId'>): string => r.conversationId || r.id;

/** Follow-ups within this time of an approved answer run without asking again. */
export const FOLLOWUP_ALLOW_MS = 30 * 60_000;
/** After this long, a follow-up starts a new conversation instead. */
export const CONVERSATION_MS = 24 * 3_600_000;

export interface PresenceInfo {
  agent: AgentName | null;
  project: string;
}

export const ONLINE_WINDOW_MS = 90_000;
export const HEARTBEAT_MS = 30_000;
export const INVITE_TTL_MS = 10 * 60_000;
export const LIMITS = {
  text: 2000, answer: 8000, name: 40, error: 300, assignees: 8,
  /** Questions in one conversation, the first included. */
  turns: 10,
  sources: 12, sourcePath: 300, sourceLines: 40, sourceWhy: 200, notes: 6, note: 300, followUps: 3, followUp: 200,
} as const;

/** Names are used as @mentions, so they stay simple. Spaces are not allowed. */
export const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;
export function validName(v: string): boolean {
  return NAME_PATTERN.test(v);
}

export function isOnline(m: Pick<Member, 'lastSeen'>, now: number = Date.now()): boolean {
  return now - m.lastSeen < ONLINE_WINDOW_MS;
}

export const TERMINAL_REQUEST: ReadonlySet<RequestStatus> = new Set(['answered', 'declined', 'cancelled', 'failed']);

// ───────────────────────── discussion threads: follow-up questions and PR reviews

export type ThreadKind = 'followup' | 'review';
/** What a reviewer decided with a message. '' is a plain reply. */
export type Verdict = '' | 'approved' | 'changes' | 'comment';
export type ThreadStatus = 'open' | 'closed';

/**
 * A private conversation. Only the people in `participants` can read it or write to it; it is not part of the
 * team-wide feed. A follow-up is about a task; a review is about a pull request link.
 */
export interface Thread {
  id: string;
  kind: ThreadKind;
  /** The task this is about, or '' / 0 when it is not tied to one. */
  taskId: string;
  taskNum: number;
  title: string;
  /** The pull request link for a review, '' for a follow-up. */
  prUrl: string;
  createdByUid: string;
  createdByName: string;
  /** User ids, creator first. `participantNames` lines up with it. */
  participants: string[];
  participantNames: string[];
  status: ThreadStatus;
  /** The latest message, so lists and notifications need no extra reads. */
  lastText: string;
  lastFromUid: string;
  lastFromName: string;
  lastVerdict: Verdict;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadMessage {
  id: string;
  fromUid: string;
  fromName: string;
  text: string;
  verdict: Verdict;
  createdAt: number;
}

export const THREAD_LIMITS = { participants: 20, title: 200, url: 500, preview: 200, messages: 300 } as const;
