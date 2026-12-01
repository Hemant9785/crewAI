import type {
  AnswerDetails,
  BillingAction,
  Broadcast,
  Invite,
  Member,
  MyTeam,
  PlanInfo,
  PresenceInfo,
  ReadRequest,
  Task,
  TaskStatus,
  Team,
  Thread,
  ThreadKind,
  ThreadMessage,
  ThreadStatus,
  Verdict,
} from './types.js';

export type Unsubscribe = () => void;

export class BackendError extends Error {
  constructor(
    public readonly code:
      | 'permission-denied'
      | 'not-found'
      | 'invalid'
      | 'expired'
      | 'conflict'
      | 'unavailable'
      /** A plan limit (members or questions); a manager can upgrade. */
      | 'limit',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Everything the app needs from a team service. Firebase is one implementation;
 * the in-memory one is used by tests. The UI never talks to Firebase directly.
 */
export interface Backend {
  readonly uid: string;
  /** Called when a live subscription fails (for example permission lost or offline). */
  onError?: (e: BackendError) => void;
  /**
   * Best estimate of the service's clock. Event times are server times, so "what is new" must be
   * judged against this, never against the laptop's own clock.
   */
  serverNow(): number;

  createTeam(teamName: string, displayName: string): Promise<Team>;
  /** Manager only. Six digits, valid ten minutes, one successful claim. */
  createInvite(teamId: string): Promise<Invite>;
  joinTeam(code: string, displayName: string): Promise<Team>;
  getTeam(teamId: string): Promise<Team | null>;
  /**
   * Teams I am a member of on any device, including closed ones (flagged by `closedAt`). Teams I left or was
   * removed from are not listed.
   */
  listMyTeams(): Promise<MyTeam[]>;
  /** Manager only. Removes someone (not the team owner) and frees their name. */
  removeMember(teamId: string, uid: string): Promise<void>;
  /** Leave the team yourself. The owner cannot leave; they close it instead. */
  leaveTeam(teamId: string): Promise<void>;
  /**
   * Owner only, and permanent. Afterwards nobody can read or write the team's data or join it. Members can
   * still read the team record, so they learn it is closed. Stored records are not erased.
   */
  closeTeam(teamId: string): Promise<void>;
  /** The team record, for anyone with a membership, including after the team is closed. */
  subscribeTeam(teamId: string, cb: (team: Team) => void): Unsubscribe;
  /** Manager only. Makes a member a manager. */
  promoteMember(teamId: string, uid: string): Promise<void>;

  heartbeat(teamId: string, info: PresenceInfo): Promise<void>;
  subscribeMembers(teamId: string, cb: (members: Member[]) => void): Unsubscribe;

  sendBroadcast(teamId: string, text: string): Promise<Broadcast>;
  subscribeBroadcasts(teamId: string, cb: (items: Broadcast[]) => void): Unsubscribe;

  createTasks(
    teamId: string,
    items: { assigneeUid: string; assigneeName: string; text: string }[],
  ): Promise<Task[]>;
  /** Assignee, assigner or a manager may update. */
  updateTask(teamId: string, taskId: string, patch: { status: TaskStatus; note?: string }): Promise<void>;
  subscribeTasks(teamId: string, cb: (items: Task[]) => void): Unsubscribe;

  /**
   * A question to a teammate's agent. With `parentId` it follows up an answered question of mine to the same
   * teammate, as the next turn of that conversation (at most LIMITS.turns).
   */
  createRequest(
    teamId: string,
    input: { targetUid: string; targetName: string; question: string; parentId?: string },
  ): Promise<ReadRequest>;
  /** Asker only, only while pending, never for a follow-up. Appends the previous target to movedFrom. */
  rerouteRequest(
    teamId: string,
    requestId: string,
    target: { uid: string; name: string },
  ): Promise<void>;
  /** Asker only, while pending or running. */
  cancelRequest(teamId: string, requestId: string): Promise<void>;
  /** Current target only, while pending or running. */
  respondRequest(
    teamId: string,
    requestId: string,
    patch: {
      status: 'running' | 'answered' | 'declined' | 'failed';
      answer?: string;
      agent?: string;
      error?: string;
      /** Sources, confidence and the rest, with an answer. */
      details?: AnswerDetails;
    },
  ): Promise<void>;
  /** Requests where I am the asker, the current target, or a previous target. */
  subscribeRequests(teamId: string, cb: (items: ReadRequest[]) => void): Unsubscribe;

  /**
   * Starts a private thread with the chosen people (you are always included). The text is its first message.
   * A review needs a valid https pull request link; a follow-up may be about one of your team's tasks.
   */
  createThread(
    teamId: string,
    input: {
      kind: ThreadKind;
      taskId?: string;
      title: string;
      prUrl?: string;
      participants: { uid: string; name: string }[];
      text: string;
    },
  ): Promise<Thread>;
  /** Participants only, while the thread is open. Only a reviewer (not the author) may attach a verdict. */
  postMessage(teamId: string, threadId: string, input: { text: string; verdict?: Verdict }): Promise<void>;
  /** The person who started the thread closes or reopens it. */
  setThreadStatus(teamId: string, threadId: string, status: ThreadStatus): Promise<void>;
  /** Threads I take part in, newest activity first. Nobody else's threads are ever delivered. */
  subscribeThreads(teamId: string, cb: (items: Thread[]) => void): Unsubscribe;
  /** Messages of one thread, oldest first. Empty unless I am a participant. */
  subscribeMessages(teamId: string, threadId: string, cb: (items: ThreadMessage[]) => void): Unsubscribe;

  /** The team's plan, member count and questions this month. Any member may read it; nobody may write it. */
  getPlan(teamId: string): Promise<PlanInfo>;
  /**
   * Managers only. Asks the billing service for a checkout link (`upgrade`), a customer portal link (`manage`), or
   * to change the number of paid seats (`seats`). The plan itself changes only when the payment provider confirms.
   * Links are returned, never opened.
   */
  billing(teamId: string, action: BillingAction): Promise<{ url?: string; message: string }>;

  close(): Promise<void>;
}
