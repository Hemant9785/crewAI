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

// ───────────────────────── plans and limits

export type PlanName = 'free' | 'starter' | 'pro' | 'enterprise' | 'team' | 'business';
export type PaidPlan = 'starter' | 'pro';
export type BillingStatus = 'active' | 'trialing' | 'past_due' | 'paused' | 'canceled';

/**
 * Plans a manager buys for themself, monthly, with the first month free. Each covers up to `teams` of the teams they
 * manage, with up to `members` members each. The same numbers are in billing/src/config.js and on the website.
 */
export const PLAN_LIMITS: Record<PaidPlan, { teams: number; members: number }> = {
  starter: { teams: 1, members: 10 },
  pro: { teams: 5, members: 10 },
};

/**
 * A team's plan, at `billing/{teamId}`. Only the billing service (after the payment provider confirms) writes it;
 * the app and the rules only read it. No card, UPI or bank details are ever stored here.
 */
export interface Billing {
  plan: PlanName;
  status: BillingStatus;
  /** Members the team may have while the plan is paid. */
  seats: number;
  interval: 'month' | 'year' | '';
  /** When the current paid period ends (milliseconds), 0 when unknown. */
  currentPeriodEnd: number;
  cancelAtPeriodEnd: boolean;
  provider: 'paddle' | 'razorpay' | 'invoice' | '';
  /** Whose plan covers the team ('' for a plan set for this team alone, such as Enterprise by invoice). */
  ownerUid: string;
}

/** The signed-in person's own plan, at `accounts/{uid}`; only they can read it. */
export interface Account {
  plan: 'starter' | 'pro' | 'enterprise';
  status: BillingStatus;
  teamsLimit: number;
  membersPerTeam: number;
  /** Teams the plan covers. */
  teams: string[];
  currentPeriodEnd: number;
  cancelAtPeriodEnd: boolean;
  /** When the free first month ends (milliseconds), 0 when not in it. */
  trialEnd: number;
  provider: 'paddle' | 'invoice' | '';
}

/** What `/plan` shows. */
export interface PlanInfo {
  billing: Billing | null;
  /** The plan of the person asking, whichever team it covers. */
  account: Account | null;
  members: number;
  /** Questions asked to teammates this calendar month (UTC), follow-ups included. */
  questions: number;
}

export type BillingAction =
  | { kind: 'upgrade'; plan: PaidPlan }
  | { kind: 'add' }
  | { kind: 'remove' }
  | { kind: 'change'; plan: PaidPlan }
  | { kind: 'manage' };

/** The Free plan. The same numbers are in firestore.rules. */
export const FREE_PLAN = { members: 3, questionsPerMonth: 50 } as const;

/** Paid and in good standing. A failed renewal (past_due) keeps working while the provider retries. */
export function isPaid(b: { plan: string; status: BillingStatus } | null | undefined): boolean {
  return !!b && b.plan !== 'free' && (b.status === 'active' || b.status === 'trialing' || b.status === 'past_due');
}
/**
 * How many open teams a person may own: 1, or as many as their paid plan covers (Pro: 5). Joining other people's
 * teams is not limited. The same rule is in firestore.rules (teamAllowance).
 */
export function ownedTeamLimit(a: Account | null | undefined): number {
  return a && isPaid(a) && a.teamsLimit > 1 ? a.teamsLimit : 1;
}
export function memberLimit(b: Billing | null | undefined): number {
  return b && isPaid(b) ? b.seats : FREE_PLAN.members;
}
/** null means unlimited. */
export function questionLimit(b: Billing | null | undefined): number | null {
  return isPaid(b) ? null : FREE_PLAN.questionsPerMonth;
}
/** The usage document of a month, as the rules name it: "2026-12" style without zero padding ("2026-1"). */
export function usageMonth(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
}
