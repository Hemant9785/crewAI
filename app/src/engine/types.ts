import type { AgentRunner } from '../agents.js';
import type { Backend } from '../backend.js';
import type { Entry, LocalStore } from '../config.js';
import type { AgentName, AgentPref, Broadcast, Member, ReadRequest, Task, Team, Thread } from '../types.js';

/** The team lists as they arrive from the service. */
export interface RawData {
  members: Member[];
  tasks: Task[];
  broadcasts: Broadcast[];
  requests: ReadRequest[];
  threads: Thread[];
}

export type Attention =
  | { type: 'consent'; request: ReadRequest }
  | {
      type: 'pending';
      request: ReadRequest;
      targetOnline: boolean;
      /** Teammates who are online and have an agent, other than the current target. */
      alternatives: Member[];
      /** True once the asker chose to wait; shown as a quiet one-line status. */
      compact: boolean;
    };

export interface EngineState {
  ready: boolean;
  team: Team | null;
  me: Member | null;
  members: Member[];
  tasks: Task[];
  broadcasts: Broadcast[];
  requests: ReadRequest[];
  threads: Thread[];
  entries: Entry[];
  agent: AgentName | null;
  available: AgentName[];
  pref: AgentPref;
  attention: Attention[];
  busy: string;
  now: number;
  error: string;
  /** False when another crewai window on this laptop answers teammates' questions. */
  responder: boolean;
  /** The owner closed this team while it was open here. */
  inactive: boolean;
  /** Every team list (members, tasks, broadcasts, questions, conversations) has arrived at least once. */
  loaded: boolean;
}

/** `keepDraft` tells the UI to put the text back in the message box because nothing was sent. */
export type Outcome = { action?: 'quit' | 'new' | 'tasks' | 'threads' | 'switch-team' | 'confirm-leave'; keepDraft?: boolean };

export interface EngineDeps {
  backend: Backend;
  store: LocalStore;
  runner: AgentRunner;
  folder: string;
  now?: () => number;
  /** 0 disables the timers (tests call tick() themselves). */
  tickMs?: number;
  heartbeatMs?: number;
  /**
   * For the `crewai` command: load the team and act, but do not answer teammates' questions, report presence,
   * detect agents up front, or change what the chat window has marked as seen. It may still answer one
   * question the person approved, after claiming the responder lock with `claimResponder()`.
   */
  headless?: boolean;
  /** Opens a checkout or billing page the person asked for with /plan upgrade or /plan manage. Absent in tests. */
  openLink?: (url: string) => boolean;
}
