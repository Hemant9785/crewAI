import { LIMITS, PLAN_LIMITS, type Member } from './types.js';

export interface CommandInfo {
  name: string;
  usage: string;
  desc: string;
}

export const COMMANDS: CommandInfo[] = [
  { name: 'read', usage: '/read [@name] question', desc: 'ask a project (add @name for a teammate)' },
  { name: 'more', usage: '/more [@name] question', desc: 'follow up the last answer from a teammate' },
  { name: 'task', usage: '/task @name… what to do', desc: 'assign work to one or more people' },
  { name: 'broadcast', usage: '/broadcast message', desc: 'message the whole team' },
  { name: 'tasks', usage: '/tasks', desc: 'open the task board' },
  { name: 'followup', usage: '/followup T-4 [@name] question', desc: 'ask about a task, privately' },
  { name: 'review', usage: '/review <link> @name comments', desc: 'share a pull request for review' },
  { name: 'threads', usage: '/threads', desc: 'your private conversations' },
  { name: 'invite', usage: '/invite', desc: 'get a code to add someone (managers)' },
  { name: 'team', usage: '/team [switch]', desc: 'people and switching teams' },
  { name: 'leave', usage: '/leave', desc: 'leave this team (the owner closes it)' },
  { name: 'plan', usage: '/plan [upgrade|seats|manage]', desc: 'your plan and limits; managers upgrade' },
  { name: 'agent', usage: '/agent [codex|claude|auto]', desc: 'switch your coding agent' },
  { name: 'new', usage: '/new', desc: 'start a new chat' },
  { name: 'help', usage: '/help', desc: 'show commands' },
  { name: 'quit', usage: '/quit', desc: 'close crewai' },
];

export type Parsed =
  | { kind: 'read'; question: string; target?: string }
  /** A follow-up to my latest answered question (to that teammate, if named). */
  | { kind: 'more'; question: string; target?: string }
  | { kind: 'task'; assignees: string[]; text: string }
  | { kind: 'broadcast'; text: string }
  | { kind: 'tasks' }
  | { kind: 'followup'; taskNum: number; recipients: string[]; text: string }
  | { kind: 'review'; url: string; reviewers: string[]; text: string }
  | { kind: 'threads' }
  | { kind: 'team'; sub?: string; target?: string }
  | { kind: 'agent'; name?: string }
  | { kind: 'plan'; req: PlanRequest }
  | { kind: 'new' | 'help' | 'quit' }
  | { kind: 'ask'; text: string }
  | { kind: 'empty' }
  | { kind: 'error'; message: string };

const MENTION = /@([\w.-]+)/g;
/** A mention starts a word, so "ops@example.com" is not one. */
const WORD_MENTION = /(^|\s)@([\w.-]+)/g;

export function parseInput(raw: string): Parsed {
  const input = raw.trim();
  if (!input) return { kind: 'empty' };
  if (input.length > LIMITS.text) {
    return { kind: 'error', message: `That's too long (max ${LIMITS.text} characters).` };
  }
  if (!input.startsWith('/')) return { kind: 'ask', text: input };

  const m = /^\/(\S*)\s*([\s\S]*)$/.exec(input)!;
  const name = (m[1] ?? '').toLowerCase();
  const rest = (m[2] ?? '').trim();

  switch (name) {
    case 'read': {
      const mentions = [...rest.matchAll(WORD_MENTION)].map((x) => x[2]!);
      if (mentions.length > 1) {
        return { kind: 'error', message: 'Ask one teammate at a time, for example /read @hemant question.' };
      }
      const question = rest.replace(WORD_MENTION, '$1').replace(/\s+/g, ' ').trim();
      if (!question) return { kind: 'error', message: 'Add a question after /read.' };
      return { kind: 'read', question, target: mentions[0] };
    }
    case 'more': {
      // Only a leading @name picks the teammate, so the question itself may mention @things.
      const lead = /^@([\w.-]+)(?:\s+|$)([\s\S]*)$/.exec(rest);
      const question = (lead ? lead[2]! : rest).replace(/\s+/g, ' ').trim();
      if (!question) return { kind: 'error', message: 'Add your follow-up after /more, for example /more what about logout?' };
      return { kind: 'more', question, target: lead?.[1] };
    }
    case 'task': {
      const lead = /^((?:@[\w.-]+(?:\s+|$))+)([\s\S]*)$/.exec(rest);
      if (!lead) return { kind: 'error', message: 'Start with who it is for: /task @name what to do.' };
      const assignees = [...new Set([...lead[1]!.matchAll(MENTION)].map((x) => x[1]!.toLowerCase()))];
      const text = lead[2]!.trim();
      if (!text) return { kind: 'error', message: 'Add what needs doing after the names: /task @name what to do.' };
      if (assignees.length > LIMITS.assignees) {
        return { kind: 'error', message: `Assign at most ${LIMITS.assignees} people at once.` };
      }
      return { kind: 'task', assignees, text };
    }
    case 'broadcast':
      if (!rest) return { kind: 'error', message: 'Add a message after /broadcast.' };
      return { kind: 'broadcast', text: rest };
    case 'tasks':
      return { kind: 'tasks' };
    case 'threads':
    case 'inbox':
      return { kind: 'threads' };
    case 'followup': {
      const m = /^#?(?:T-?)?(\d+)\s+([\s\S]*)$/i.exec(rest);
      if (!m) return { kind: 'error', message: 'Say which task: /followup T-4 @name your question.' };
      const body = m[2]!.trim();
      const lead = /^((?:@[\w.-]+\s+)+)([\s\S]*)$/.exec(body);
      const recipients = lead ? [...lead[1]!.matchAll(MENTION)].map((x) => x[1]!.toLowerCase()) : [];
      const text = (lead ? lead[2]! : body).trim();
      if (!text) return { kind: 'error', message: 'Add your question after the task number.' };
      return { kind: 'followup', taskNum: Number(m[1]), recipients: [...new Set(recipients)], text };
    }
    case 'review': {
      const m = /^(\S+)\s*([\s\S]*)$/.exec(rest);
      if (!m) return { kind: 'error', message: 'Paste the pull request link: /review https://... @name your comments' };
      const body = m[2]!.trim();
      const lead = /^((?:@[\w.-]+\s*)+)([\s\S]*)$/.exec(body);
      const reviewers = lead ? [...lead[1]!.matchAll(MENTION)].map((x) => x[1]!.toLowerCase()) : [];
      if (reviewers.length === 0) return { kind: 'error', message: 'Say who should review it: /review <link> @name your comments (or @team).' };
      return { kind: 'review', url: m[1]!, reviewers: [...new Set(reviewers)], text: (lead ? lead[2]! : '').trim() };
    }
    case 'invite':
      // Short for /team invite. The code is not tied to a person, so a name here would mislead.
      if (rest) return { kind: 'error', message: 'Type /invite on its own, then share the code it shows.' };
      return { kind: 'team', sub: 'invite', target: undefined };
    case 'leave':
      if (rest) return { kind: 'error', message: 'Type /leave on its own. It leaves the team you are in.' };
      return { kind: 'team', sub: 'leave', target: undefined };
    case 'team': {
      const [sub, ...more] = rest.split(/\s+/).filter(Boolean);
      const target = more.join(' ').replace(/^@/, '') || undefined;
      return { kind: 'team', sub: sub?.toLowerCase(), target };
    }
    case 'agent':
      return { kind: 'agent', name: rest.toLowerCase() || undefined };
    case 'plan': {
      const req = parsePlanWords(rest.split(/\s+/).filter(Boolean));
      return 'error' in req ? { kind: 'error', message: req.error } : { kind: 'plan', req };
    }
    case 'new':
    case 'help':
      return { kind: name };
    case 'quit':
    case 'exit':
      return { kind: 'quit' };
    default:
      return { kind: 'error', message: `Unknown command /${name}. Type / to see commands.` };
  }
}

export type Resolved = { member: Member } | { error: string };

/** Case-insensitive exact match first, then a unique prefix. */
export function resolveMention(name: string, members: Member[]): Resolved {
  const key = (s: string) => mentionName(s).toLowerCase();
  const q = key(name);
  const exact = members.filter((x) => key(x.name) === q);
  if (exact.length === 1) return { member: exact[0]! };
  if (exact.length > 1) return { error: `More than one person is called ${name}.` };
  const prefix = members.filter((x) => key(x.name).startsWith(q));
  if (prefix.length === 1) return { member: prefix[0]! };
  if (prefix.length > 1) return { error: `${name} could be ${prefix.map((p) => p.name).join(' or ')}.` };
  return { error: `Nobody called ${name} is in this team.` };
}

/** Current @-token being typed at the end of the composer, if any. */
export function activeMention(text: string): { query: string; start: number } | null {
  const m = /(^|\s)@([\w.-]*)$/.exec(text);
  if (!m) return null;
  return { query: m[2]!, start: text.length - m[2]!.length - 1 };
}

export function mentionName(name: string): string {
  return name.replace(/\s+/g, '_');
}

export type PlanRequest =
  | { sub: 'show' }
  | { sub: 'upgrade'; plan?: 'starter' | 'pro' }
  | { sub: 'add' }
  | { sub: 'remove' }
  | { sub: 'change'; plan: 'starter' | 'pro' }
  | { sub: 'manage' };

export const PLAN_USAGE = 'Use /plan, /plan upgrade [starter|pro], /plan add, /plan remove, /plan change <starter|pro> or /plan manage.';

const paidPlan = (w: string | undefined): 'starter' | 'pro' | null => (w === 'starter' || w === 'pro' ? w : null);

export function parsePlanWords(words: string[]): PlanRequest | { error: string } {
  const [sub, ...rest] = words.map((w) => w.toLowerCase());
  const alone = (r: PlanRequest): PlanRequest | { error: string } => (rest.length ? { error: `Type /plan ${sub} on its own.` } : r);
  if (!sub || sub === 'show' || sub === 'status') return rest.length ? { error: PLAN_USAGE } : { sub: 'show' };
  if (sub === 'manage' || sub === 'billing' || sub === 'invoices' || sub === 'cancel') return alone({ sub: 'manage' });
  if (sub === 'add') return alone({ sub: 'add' });
  if (sub === 'remove') return alone({ sub: 'remove' });
  if (sub === 'change' || sub === 'switch') {
    const plan = rest.length === 1 ? paidPlan(rest[0]) : null;
    return plan ? { sub: 'change', plan } : { error: 'Say which plan: /plan change pro or /plan change starter.' };
  }
  if (sub === 'upgrade' || sub === 'buy' || sub === 'start') {
    if (rest.length === 0) return { sub: 'upgrade' };
    const plan = rest.length === 1 ? paidPlan(rest[0]) : null;
    return plan ? { sub: 'upgrade', plan } : { error: `"${rest.join(' ')}" is not a plan. Plans are starter (${PLAN_LIMITS.starter.teams} team) and pro (${PLAN_LIMITS.pro.teams} teams). ${PLAN_USAGE}` };
  }
  return { error: PLAN_USAGE };
}
