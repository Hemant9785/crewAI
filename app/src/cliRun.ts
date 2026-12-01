// The non-interactive `crewai <command>` form. Coding agents run it (guided by skill/crewai/SKILL.md); people
// can too. It uses the same team actions, words and local files as the chat window, so both always agree.
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import type { AgentRunner } from './agents.js';
import { BackendError, type Backend } from './backend.js';
import { detectVia, parseCliArgs, type CliFlags } from './cliArgs.js';
import { parseInput, parsePlanWords } from './commands.js';
import type { LocalStore } from './config.js';
import { Engine } from './engine.js';
import { clip, formatCode } from './format.js';
import { buildInbox } from './inbox.js';
import { askTeammate, assignTasks, changeTask, findMember, findTask, followUp, followUpParent, OpsError, toOpsError, type TeamView } from './ops.js';
import { answerHeader, answerMeta, inviteLine, memberLine, STATUS_LABEL, taskLine, teamEvents, teamLine } from './present.js';
import { runPlan } from './planOps.js';
import { planLabel } from './plans.js';
import { startFollowup, startReview, threadLabel, unreadThreads } from './threads.js';
import { conversationOf, isOnline, isPaid, memberLimit, questionLimit, TERMINAL_REQUEST, type Member, type MyTeam, type ReadRequest, type Task, type TaskStatus, type Team, type Thread } from './types.js';
import { visibleTasks } from './ui/tasklist.js';

export interface CliDeps {
  store: LocalStore;
  /** Signs in to the team service. Throws OpsError('not-configured') when it is not set up. */
  connect(): Promise<Backend>;
  runner: AgentRunner;
  folder: string;
  env: Record<string, string | undefined>;
  version: string;
  skillVersion: number;
  /** How often to look for changes while waiting (tests use small values). */
  pollMs?: number;
}

export interface CliResult {
  code: number;
  json: Record<string, unknown>;
  text: string;
}

const JSON_SCHEMA = 1;
const LOAD_TIMEOUT_MS = 20_000;
const TASK_VERBS: Record<string, TaskStatus> = { start: 'in_progress', done: 'done', help: 'needs_help', cancel: 'cancelled' };

const USAGE = `crewai commands (add --json for machine-readable output):
  crewai status                         who you are, your team, what needs you
  crewai inbox                          approvals, tasks and messages waiting for you
  crewai approve <id> [--for-7-days]    let a teammate's question run (once by default)
  crewai decline <id>
  crewai team create <name> --as <you>  crewai team join <code> --as <you>
  crewai team list | switch <name> | members | promote @x --yes | remove @x --yes | leave --yes
  crewai invite                         a one-time code for someone to join (managers)
  crewai task @a @b <what to do>        crewai task start|done|help|cancel T-4 [note]
  crewai tasks [--all|--open]           crewai broadcast <message>
  crewai read @name <question> [--wait <s>]   crewai requests   crewai request <id> | cancel <id> | move <id> @name
  crewai more [@name] <question>        follow up your latest answer (or: crewai read --followup <id> <question>)
  crewai followup T-4 [@name] <question>      crewai review <https link> @name <comments>
  crewai threads    crewai thread <id> [--reply <text>] [--verdict approved|changes|comment]
  crewai feed                           what changed since you last ran it
  crewai plan                           the team's plan, members and questions this month
  crewai plan upgrade [starter|pro]     a link to start a plan, first month free (managers)
  crewai plan add | remove | change <starter|pro> | manage   put this team on your plan, take it off, switch, billing
Options: --team <name> acts on another of your teams. --via <name> labels who ran it.`;

const ok = (message: string, data: Record<string, unknown> = {}): CliResult => ({
  code: 0, json: { ok: true, schema: JSON_SCHEMA, ...data, message }, text: message,
});
const fail = (e: OpsError): CliResult => ({
  code: e.code === 'usage' ? 2 : 1, json: { ok: false, schema: JSON_SCHEMA, error: e.code, message: e.message }, text: e.message,
});
const usage = (message: string) => new OpsError('usage', message);

/** Machine-readable records. Text a teammate wrote is marked, so agents treat it as data. */
const taskJson = (t: Task) => ({
  id: t.id, ref: `T-${t.num}`, num: t.num, status: t.status, statusLabel: STATUS_LABEL[t.status], assignee: t.assigneeName,
  assigner: t.assignerName, text: t.text, note: t.note, createdAt: t.createdAt, updatedAt: t.updatedAt, untrusted: ['text', 'note'],
});
const requestJson = (r: ReadRequest) => ({
  id: r.id, status: r.status, asker: r.askerName, target: r.targetName, question: r.question, answer: r.answer,
  agent: r.agent, error: r.error, createdAt: r.createdAt, updatedAt: r.updatedAt,
  conversation: conversationOf(r), turn: r.turn, followsUp: r.parentId || null,
  sources: r.details?.sources ?? [], confidence: r.details?.confidence || null, notFound: r.details?.notFound ?? [],
  suggestedFollowUps: r.details?.followUps ?? [], declined: r.details?.refusals ?? [], repo: r.details?.repo ?? null,
  untrusted: ['question', 'answer', 'error', 'sources', 'notFound', 'suggestedFollowUps', 'declined'],
});
const threadJson = (t: Thread, unread: boolean) => ({
  id: t.id, kind: t.kind, label: threadLabel(t), title: t.title, prUrl: t.prUrl, status: t.status, startedBy: t.createdByName,
  people: t.participantNames, lastFrom: t.lastFromName, lastText: t.lastText, lastVerdict: t.lastVerdict, unread,
  updatedAt: t.updatedAt, untrusted: ['title', 'lastText'],
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms: number, poll: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= end) return false;
    await sleep(poll);
  }
  return true;
}

interface Loaded {
  backend: Backend;
  team: Team;
  engine: Engine;
  me: Member;
  view: TeamView;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<CliResult> {
  const parsed = parseCliArgs(argv);
  if ('error' in parsed) return fail(usage(`${parsed.error}\n\n${USAGE}`));
  const { words, flags } = parsed;
  try {
    return await new Cli(deps, flags).run(words);
  } catch (e) {
    return fail(toOpsError(e));
  }
}

class Cli {
  private readonly via: string;
  private readonly poll: number;
  private backendP: Promise<Backend> | null = null;

  constructor(private d: CliDeps, private f: CliFlags) {
    this.via = detectVia(d.env, f.via);
    this.poll = d.pollMs ?? 500;
  }

  private backend(): Promise<Backend> {
    this.backendP ??= this.d.connect();
    return this.backendP;
  }

  async run(words: string[]): Promise<CliResult> {
    try {
      return await this.dispatch(words);
    } finally {
      if (this.backendP) await (await this.backendP.catch(() => null))?.close().catch(() => {});
    }
  }

  private async dispatch(words: string[]): Promise<CliResult> {
    const [cmd, sub, ...more] = words;
    const after = (n: number) => words.slice(n).join(' ').trim();
    switch (cmd) {
      case 'status':
        return this.status();
      case 'teams':
        return this.teamList();
      case 'team':
        switch (sub) {
          case 'create': return this.teamCreate(after(2));
          case 'join': return this.teamJoin(after(2));
          case 'list': return this.teamList();
          case 'switch': return this.teamSwitch(after(2));
          case undefined:
          case 'members': return this.withTeam((l) => this.members(l));
          case 'promote':
          case 'remove': return this.withTeam((l) => this.promoteOrRemove(l, sub, more[0] ?? ''));
          case 'leave': return this.withTeam((l) => this.leave(l));
          default: throw usage(`Unknown team command "${sub}".\n\n${USAGE}`);
        }
      case 'invite':
        if (sub) throw usage('Type crewai invite on its own; the code is not tied to a person.');
        return this.withTeam((l) => this.invite(l));
      case 'task':
        if (sub && TASK_VERBS[sub.toLowerCase()]) return this.withTeam((l) => this.taskStatus(l, sub.toLowerCase(), more[0] ?? '', more.slice(1).join(' ')));
        return this.withTeam((l) => this.taskCreate(l, after(1)));
      case 'tasks':
        return this.withTeam((l) => this.tasks(l));
      case 'broadcast':
        return this.withTeam((l) => this.broadcast(l, after(1)));
      case 'read':
        return this.withTeam((l) => this.read(l, after(1)));
      case 'more':
        return this.withTeam((l) => this.more(l, after(1)));
      case 'plan':
        return this.withTeam((l) => this.plan(l, words.slice(1)));
      case 'requests':
        return this.withTeam((l) => this.requests(l));
      case 'request':
        if (sub === 'cancel') return this.withTeam((l) => this.requestCancel(l, more[0] ?? ''));
        if (sub === 'move') return this.withTeam((l) => this.requestMove(l, more[0] ?? '', more[1] ?? ''));
        return this.withTeam((l) => this.request(l, sub ?? ''));
      case 'followup':
      case 'review':
        return this.withTeam((l) => this.startThread(l, cmd, after(1)));
      case 'threads':
        return this.withTeam((l) => this.threads(l));
      case 'thread':
        return this.withTeam((l) => this.thread(l, sub ?? ''));
      case 'feed':
        return this.withTeam((l) => this.feed(l));
      case 'inbox':
        return this.withTeam((l) => this.inbox(l));
      case 'approve':
      case 'decline':
        return this.withTeam((l) => this.decide(l, cmd, sub ?? ''));
      default:
        throw usage(USAGE);
    }
  }

  // ───────────────────────── loading

  private async listTeams(b: Backend): Promise<MyTeam[]> {
    const mine = await b.listMyTeams();
    const s = this.d.store.settings();
    // Teams joined before the service kept a list are still remembered on this device.
    const local = [
      ...(s.teamId ? [{ teamId: s.teamId, teamName: s.teamName, displayName: s.displayName }] : []),
      ...s.pastTeams,
    ];
    for (const p of local) {
      if (mine.some((m) => m.team.id === p.teamId)) continue;
      try {
        const team = await b.getTeam(p.teamId);
        if (team) mine.push({ team, role: null, name: team.closedAt === undefined ? p.displayName : '' });
      } catch {
        /* no longer a member */
      }
    }
    return mine;
  }

  private async withTeam(fn: (l: Loaded) => Promise<CliResult>): Promise<CliResult> {
    const backend = await this.backend();
    const s = this.d.store.settings();
    let teamId = s.teamId;
    if (this.f.team) teamId = this.pick(await this.listTeams(backend), this.f.team).team.id;
    if (!teamId) throw new OpsError('no-team', 'You are not in a team on this laptop yet. Create one (crewai team create <name> --as <you>) or join with a code (crewai team join <code> --as <you>).');
    let team: Team | null;
    try {
      team = await backend.getTeam(teamId);
    } catch (e) {
      if (e instanceof BackendError && e.code === 'permission-denied') {
        throw new OpsError('permission-denied', 'You no longer have access to that team (you may have been removed). See crewai team list.');
      }
      throw e;
    }
    if (!team) throw new OpsError('not-found', 'That team no longer exists. See crewai team list.');
    if (team.closedAt !== undefined) throw new OpsError('team-closed', `${team.name} was closed by its owner and cannot be opened again.`);
    const engine = new Engine({ backend, store: this.d.store, runner: this.d.runner, folder: this.d.folder, headless: true, tickMs: 0, heartbeatMs: 0 });
    try {
      await engine.start(team);
      if (!(await until(() => engine.state.loaded, LOAD_TIMEOUT_MS, Math.min(this.poll, 100)))) {
        throw new OpsError('offline', 'The team service did not answer in time. Try again.');
      }
      const me = engine.state.me;
      if (!me) throw new OpsError('permission-denied', `You are no longer a member of ${team.name}.`);
      const view: TeamView = { backend, teamId: team.id, me, members: engine.state.members, tasks: engine.state.tasks };
      return await fn({ backend, team, engine, me, view });
    } finally {
      await engine.stop();
    }
  }

  private pick(teams: MyTeam[], query: string): MyTeam {
    const q = query.trim().toLowerCase();
    if (!q) throw usage('Say which team: crewai team switch <name>.');
    const exact = teams.filter((t) => t.team.name.toLowerCase() === q || t.team.id === query.trim());
    const found = exact.length ? exact : teams.filter((t) => t.team.name.toLowerCase().startsWith(q));
    if (found.length === 1) return found[0]!;
    if (found.length > 1) throw new OpsError('ambiguous-member', `"${query}" could be ${found.map((t) => t.team.name).join(' or ')}.`);
    throw new OpsError('not-found', `You are not in a team called "${query}". Your teams: ${teams.map((t) => t.team.name).join(', ') || 'none'}.`);
  }

  private journal(l: Loaded, text: string): void {
    this.d.store.appendJournal(this.d.folder, {
      key: randomBytes(6).toString('hex'), at: l.backend.serverNow(), teamId: l.team.id, text: clip(text, 400), via: this.via,
    });
  }

  private displayName(): string {
    const name = (this.f.as ?? this.d.store.settings().displayName).trim();
    if (!name) throw new OpsError('needs-name', 'Say what name teammates should see: add --as <name> (letters, numbers, . _ -, no spaces).');
    return name;
  }

  // ───────────────────────── status, teams

  private async status(): Promise<CliResult> {
    const base = { version: this.d.version, skillVersion: this.d.skillVersion, windowOpen: this.d.store.responderHeld() };
    await this.backend();
    if (!this.d.store.settings().teamId && !this.f.team) {
      return ok('Signed in. You are not in a team on this laptop yet: create one or join with a code.', { ...base, team: null, me: null });
    }
    return this.withTeam(async (l) => {
      const s = l.engine.state;
      const items = buildInbox({ me: l.me, tasks: s.tasks, requests: s.requests, threads: s.threads }, this.d.store.settings().threadsSeen);
      const count = (type: string) => items.filter((i) => i.type === type).length;
      const myOpen = s.tasks.filter((t) => t.assigneeUid === l.me.uid && (t.status === 'todo' || t.status === 'in_progress' || t.status === 'needs_help')).length;
      const online = s.members.filter((m) => isOnline(m, l.backend.serverNow())).length;
      const counts = {
        approvalsWaiting: count('approval'), newTasks: count('task'), helpRequests: count('help'),
        reviews: count('review'), messages: count('message'), myOpenTasks: myOpen,
      };
      const role = l.team.ownerUid === l.me.uid ? 'owner' : l.me.role;
      const waiting = items.length ? `${items.length} item${items.length > 1 ? 's' : ''} in your inbox (crewai inbox).` : 'Nothing waiting for you.';
      return ok(`${l.team.name} — you are ${l.me.name} (${role}) · ${s.members.length} members, ${online} online · ${myOpen} open task${myOpen === 1 ? '' : 's'} for you. ${waiting}`, {
        ...base, team: { id: l.team.id, name: l.team.name }, me: { name: l.me.name, role, project: l.me.project }, ...counts, inbox: items.length,
      });
    });
  }

  private async teamCreate(name: string): Promise<CliResult> {
    if (!name) throw usage('Say the team name: crewai team create <name> --as <you>.');
    const me = this.displayName();
    const b = await this.backend();
    const team = await b.createTeam(name, me);
    this.d.store.switchAwayFromTeam();
    this.d.store.useTeam(team.id, team.name, me);
    return ok(`Created ${team.name}. You are its owner and a manager, named ${me}. It is now this laptop's current team. Next: crewai invite to get a code for someone.`, {
      team: { id: team.id, name: team.name }, me: { name: me, role: 'owner' },
    });
  }

  private async teamJoin(raw: string): Promise<CliResult> {
    const code = raw.replace(/[\s-]/g, '');
    if (!/^\d{6}$/.test(code)) throw new OpsError('invalid-code', 'Invite codes are six digits, for example 482 913.');
    const me = this.displayName();
    const b = await this.backend();
    let team: Team;
    try {
      team = await b.joinTeam(code, me);
    } catch (e) {
      if (e instanceof BackendError && e.code === 'not-found') throw new OpsError('invalid-code', e.message);
      throw e;
    }
    this.d.store.switchAwayFromTeam();
    this.d.store.useTeam(team.id, team.name, me);
    return ok(`Joined ${team.name} as ${me}. It is now this laptop's current team.`, { team: { id: team.id, name: team.name }, me: { name: me, role: 'member' } });
  }

  private async teamList(): Promise<CliResult> {
    const b = await this.backend();
    const teams = await this.listTeams(b);
    const current = this.d.store.settings().teamId;
    const rows = teams.map((t) => ({
      id: t.team.id, name: t.team.name, as: t.name, current: t.team.id === current, closed: t.team.closedAt !== undefined,
      role: t.team.closedAt !== undefined ? 'closed' : t.team.ownerUid === b.uid ? 'owner' : (t.role ?? 'member'),
    }));
    const text = teams.length
      ? `Your teams (▸ is current on this laptop):\n${teams.map((t) => teamLine(t, b.uid, t.team.id === current)).join('\n')}`
      : 'You are not in any team yet. Create one or join with a code.';
    return ok(text, { teams: rows });
  }

  private async teamSwitch(query: string): Promise<CliResult> {
    const b = await this.backend();
    const t = this.pick(await this.listTeams(b), query);
    if (t.team.closedAt !== undefined) throw new OpsError('team-closed', `${t.team.name} was closed by its owner and cannot be opened again.`);
    const s = this.d.store.settings();
    if (s.teamId === t.team.id) return ok(`${t.team.name} is already the current team.`, { team: { id: t.team.id, name: t.team.name } });
    const name = t.name || s.pastTeams.find((p) => p.teamId === t.team.id)?.displayName || s.displayName;
    this.d.store.switchAwayFromTeam();
    this.d.store.useTeam(t.team.id, t.team.name, name);
    const window = this.d.store.responderHeld() ? ' The crewai window that is open stays on its team until you switch it there (/team switch).' : '';
    return ok(`Switched this laptop to ${t.team.name}.${window}`, { team: { id: t.team.id, name: t.team.name } });
  }

  private async members(l: Loaded): Promise<CliResult> {
    const now = l.backend.serverNow();
    const ms = l.engine.state.members;
    const rows = ms.map((m) => ({
      name: m.name, role: l.team.ownerUid === m.uid ? 'owner' : m.role, online: isOnline(m, now), agent: m.agent,
      project: m.project, lastSeen: m.lastSeen, you: m.uid === l.me.uid,
    }));
    return ok(`${l.team.name} · ${ms.length} people\n${ms.map((m) => memberLine(m, l.me.uid, now)).join('\n')}`, { team: l.team.name, members: rows });
  }

  private async promoteOrRemove(l: Loaded, what: 'promote' | 'remove', name: string): Promise<CliResult> {
    if (!name) throw usage(`Say who: crewai team ${what} @name --yes.`);
    const who = findMember(l.view, name);
    if (!this.f.yes) {
      throw new OpsError('needs-confirmation', what === 'remove'
        ? `This removes ${who.name} from ${l.team.name}; they lose access to its messages and tasks. Run again with --yes to confirm.`
        : `This makes ${who.name} a manager of ${l.team.name}, able to invite and remove people. Run again with --yes to confirm.`);
    }
    if (l.me.role !== 'manager') throw new OpsError('not-a-manager', `Only managers can ${what} people.`);
    if (what === 'remove') await l.backend.removeMember(l.team.id, who.uid);
    else await l.backend.promoteMember(l.team.id, who.uid);
    this.journal(l, `/team ${what} @${who.name}`);
    return ok(what === 'remove' ? `Removed ${who.name} from ${l.team.name}.` : `${who.name} is now a manager of ${l.team.name}.`);
  }

  private async leave(l: Loaded): Promise<CliResult> {
    const owner = l.team.ownerUid === l.me.uid;
    if (!this.f.yes) {
      throw new OpsError('needs-confirmation', owner
        ? `You own ${l.team.name}, so leaving closes it for everyone, permanently. Nobody can open its data again. Run again with --yes to confirm.`
        : `This leaves ${l.team.name}. You would need a new invite code to come back. Run again with --yes to confirm.`);
    }
    if (owner) await l.backend.closeTeam(l.team.id);
    else await l.backend.leaveTeam(l.team.id);
    this.d.store.forgetTeam(l.team.id);
    return ok(owner ? `You closed ${l.team.name}. It is no longer active for anyone.` : `You left ${l.team.name}.`, { closed: owner });
  }

  private async invite(l: Loaded): Promise<CliResult> {
    if (l.me.role !== 'manager') throw new OpsError('not-a-manager', 'Only managers can invite people.');
    const inv = await l.backend.createInvite(l.team.id);
    return ok(inviteLine(l.team.name, inv), { code: inv.code, formatted: formatCode(inv.code), team: l.team.name, expiresAt: inv.expiresAt });
  }

  // ───────────────────────── tasks and messages

  private async taskCreate(l: Loaded, rest: string): Promise<CliResult> {
    const p = parseInput(`/task ${rest}`);
    if (p.kind === 'error') throw usage(p.message.replace('/task', 'crewai task'));
    if (p.kind !== 'task') throw usage('crewai task @name what to do');
    const tasks = await assignTasks(l.view, p.assignees, p.text);
    this.journal(l, `/task ${tasks.map((t) => `@${t.assigneeName}`).join(' ')} ${p.text}`);
    return ok(tasks.map((t) => `Assigned T-${t.num} to ${t.assigneeName}: ${clip(t.text, 120)}`).join('\n'), { tasks: tasks.map(taskJson) });
  }

  private async taskStatus(l: Loaded, verb: string, ref: string, note: string): Promise<CliResult> {
    if (!ref) throw usage(`Say which task: crewai task ${verb} T-4.`);
    const t = findTask(l.view, ref);
    const status = TASK_VERBS[verb]!;
    const changed = await changeTask(l.view, t, status, note.trim() || undefined);
    if (!changed) return ok(`T-${t.num} is already ${STATUS_LABEL[status]}.`, { task: taskJson(t), changed: false });
    this.journal(l, `marked T-${t.num} ${STATUS_LABEL[status]}${note.trim() ? ` — ${note.trim()}` : ''}`);
    const updated = { ...t, status, note: note.trim() || t.note };
    return ok(status === 'done' ? `T-${t.num} done — the team was told.` : `T-${t.num} is now ${STATUS_LABEL[status]}.`, { task: taskJson(updated), changed: true });
  }

  private async tasks(l: Loaded): Promise<CliResult> {
    const filter = this.f.all ? 'all' : this.f.open ? 'open' : 'mine';
    const all = l.engine.state.tasks;
    const list = visibleTasks(all, l.me.uid, filter)
      .filter((t) => filter === 'all' || (t.status !== 'done' && t.status !== 'cancelled'))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const head = filter === 'mine' ? 'Your open tasks' : filter === 'open' ? 'Open tasks in the team' : 'All tasks';
    const text = list.length ? `${head}:\n${list.map((t) => taskLine(t, l.me.uid)).join('\n')}` : `${head}: none.`;
    return ok(text, { filter, tasks: list.map(taskJson) });
  }

  private async broadcast(l: Loaded, text: string): Promise<CliResult> {
    const p = parseInput(`/broadcast ${text}`);
    if (p.kind === 'error') throw usage(p.message.replace('/broadcast', 'crewai broadcast'));
    if (p.kind !== 'broadcast') throw usage('crewai broadcast <message>');
    await l.backend.sendBroadcast(l.team.id, p.text);
    this.journal(l, `/broadcast ${p.text}`);
    return ok(`Sent to everyone in ${l.team.name}.`);
  }

  private async waitAndDescribe(l: Loaded, r: ReadRequest): Promise<CliResult> {
    const waitS = this.f.wait ?? 0;
    if (waitS > 0) {
      await until(() => {
        const cur = l.engine.state.requests.find((x) => x.id === r.id);
        return !!cur && TERMINAL_REQUEST.has(cur.status);
      }, waitS * 1000, this.poll);
    }
    return this.describeRequest(l, l.engine.state.requests.find((x) => x.id === r.id) ?? r);
  }

  /** `crewai more [@name] <question>` and `crewai read --followup <id> <question>`. */
  private async more(l: Loaded, rest: string, parentId?: string): Promise<CliResult> {
    const p = parseInput(`/more ${rest}`);
    if (p.kind === 'error') throw usage(p.message.replace('/more', 'crewai more'));
    if (p.kind !== 'more') throw usage('crewai more [@name] question');
    const parent = parentId
      ? this.findRequest(l, parentId)
      : followUpParent(l.view, l.engine.state.requests, l.backend.serverNow(), p.target);
    if (parentId) {
      // An explicit id must be my own answered question; the team service checks it again.
      if (parent.askerUid !== l.me.uid) throw new OpsError('permission-denied', 'You can only follow up your own questions.');
      if (parent.status !== 'answered') throw new OpsError('conflict', 'You can follow up only an answered question.');
    }
    const r = await followUp(l.view, parent, p.question);
    this.journal(l, `/more @${r.targetName} ${p.question}`);
    return this.waitAndDescribe(l, r);
  }

  private async read(l: Loaded, rest: string): Promise<CliResult> {
    if (this.f.followup) return this.more(l, rest.replace(/^@[\w.-]+\s+/, ''), this.f.followup);
    const p = parseInput(`/read ${rest}`);
    if (p.kind === 'error') throw usage(p.message.replace('/read', 'crewai read'));
    if (p.kind !== 'read' || !p.target) throw usage("Say whose agent to ask: crewai read @name question. (You are already talking to your own agent.)");
    const r = await askTeammate(l.view, p.target, p.question);
    this.journal(l, `/read @${r.targetName} ${p.question}`);
    return this.waitAndDescribe(l, r);
  }

  private describeRequest(l: Loaded, r: ReadRequest): CliResult {
    const data = { request: requestJson(r) };
    if (r.status === 'answered') {
      const h = answerHeader(r);
      const more = answerMeta(r).split('\n').slice(1);
      return ok(`${h.who} (${h.meta}, best effort, not sandboxed):\n${r.answer}${more.length ? `\n${more.join('\n')}` : ''}\nFollow up with: crewai read --followup ${r.id} "<question>"`, data);
    }
    if (r.status === 'declined') return ok(`${r.targetName} declined the question.`, data);
    if (r.status === 'failed') return ok(`${r.targetName}'s agent couldn't answer${r.error ? `: ${r.error}` : '.'}`, data);
    if (r.status === 'cancelled') return ok('The question was cancelled.', data);
    const now = l.backend.serverNow();
    const target = l.engine.state.members.find((m) => m.uid === r.targetUid);
    const online = !!target && isOnline(target, now);
    const alternatives = l.engine.state.members
      .filter((m) => m.uid !== l.me.uid && m.uid !== r.targetUid && m.agent !== null && isOnline(m, now))
      .map((m) => m.name);
    const state = r.status === 'running' ? `${r.targetName}'s agent is answering.` : online ? `Waiting for ${r.targetName} to approve.` : `${r.targetName} is away; the question is saved and reaches them when they return.`;
    return ok(`${state} Check later with crewai request ${r.id}.${alternatives.length ? ` Online with an agent: ${alternatives.join(', ')}.` : ''}`, { ...data, alternatives });
  }

  private findRequest(l: Loaded, raw: string): ReadRequest {
    const id = raw.replace(/^req:/, '').trim();
    if (!id) throw usage('Say which question: crewai request <id> (see crewai requests).');
    const r = l.engine.state.requests.find((x) => x.id === id);
    if (!r) throw new OpsError('gone', 'There is no such question for you (it may have been moved or is not yours).');
    return r;
  }

  private async requests(l: Loaded): Promise<CliResult> {
    const mine = l.engine.state.requests.filter((r) => r.askerUid === l.me.uid).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);
    const text = mine.length
      ? `Your questions to teammates:\n${mine.map((r) => ` ${r.id}  ${r.targetName.padEnd(12)} ${r.status.padEnd(9)} "${clip(r.question, 70)}"`).join('\n')}`
      : 'You have not asked any teammate yet.';
    return ok(text, { requests: mine.map(requestJson) });
  }

  private async request(l: Loaded, raw: string): Promise<CliResult> {
    return this.describeRequest(l, this.findRequest(l, raw));
  }

  private async requestCancel(l: Loaded, raw: string): Promise<CliResult> {
    const r = this.findRequest(l, raw);
    if (r.askerUid !== l.me.uid) throw new OpsError('permission-denied', 'Only the person who asked can cancel a question.');
    if (r.status !== 'pending' && r.status !== 'running') throw new OpsError('gone', `That question is already ${r.status}.`);
    await l.backend.cancelRequest(l.team.id, r.id);
    this.journal(l, `cancelled the question to ${r.targetName}`);
    return ok(`Cancelled your question to ${r.targetName}.`);
  }

  private async requestMove(l: Loaded, raw: string, name: string): Promise<CliResult> {
    const r = this.findRequest(l, raw);
    if (!name) throw usage('Say who to ask instead: crewai request move <id> @name.');
    if (r.askerUid !== l.me.uid) throw new OpsError('permission-denied', 'Only the person who asked can move a question.');
    if (r.status !== 'pending') throw new OpsError('gone', `That question is already ${r.status}.`);
    const to = findMember(l.view, name);
    if (to.uid === l.me.uid) throw new OpsError('invalid', "That's you. Pick a teammate.");
    await l.backend.rerouteRequest(l.team.id, r.id, { uid: to.uid, name: to.name });
    this.journal(l, `moved the question from ${r.targetName} to ${to.name}`);
    return ok(`Moved your question to ${to.name}. ${r.targetName}'s copy was cancelled.`);
  }

  private async startThread(l: Loaded, kind: 'followup' | 'review', rest: string): Promise<CliResult> {
    const p = parseInput(`/${kind} ${rest}`);
    if (p.kind === 'error') throw usage(p.message.replace(`/${kind}`, `crewai ${kind}`));
    const ctx = { ...l.view };
    const message = p.kind === 'followup' ? await startFollowup(ctx, p) : p.kind === 'review' ? await startReview(ctx, p) : null;
    if (message === null) throw usage(kind === 'followup' ? 'crewai followup T-4 [@name] question' : 'crewai review <https link> @name comments');
    this.journal(l, `/${kind} ${rest}`);
    return ok(message);
  }

  private async threads(l: Loaded): Promise<CliResult> {
    const seen = this.d.store.settings().threadsSeen;
    const unread = new Set(unreadThreads(l.engine.state.threads, l.me.uid, seen).map((t) => t.id));
    const list = [...l.engine.state.threads].sort((a, b) => b.updatedAt - a.updatedAt);
    const text = list.length
      ? `Your private conversations:\n${list.map((t) => ` ${unread.has(t.id) ? '•' : ' '} ${t.id}  ${threadLabel(t).padEnd(16)} ${t.status === 'closed' ? '(closed) ' : ''}${t.lastFromUid === l.me.uid ? 'you' : t.lastFromName}: ${clip(t.lastText, 70)}`).join('\n')}`
      : 'You have no private conversations.';
    return ok(text, { threads: list.map((t) => threadJson(t, unread.has(t.id))) });
  }

  private async thread(l: Loaded, raw: string): Promise<CliResult> {
    const id = raw.replace(/^thread:/, '').trim();
    if (!id) throw usage('Say which conversation: crewai thread <id> (see crewai threads).');
    const t = l.engine.state.threads.find((x) => x.id === id);
    if (!t) throw new OpsError('gone', 'There is no such conversation for you.');
    if (this.f.reply !== undefined || this.f.verdict) {
      if (this.f.verdict && (t.kind !== 'review' || t.createdByUid === l.me.uid)) {
        throw new OpsError('invalid', 'Only a reviewer can approve or request changes, and only on a review.');
      }
      const text = (this.f.reply ?? '').trim() || (this.f.verdict === 'approved' ? 'Approved.' : '');
      if (!text) throw usage('Add --reply "your message" (needed when requesting changes).');
      const err = await l.engine.reply(t.id, text, this.f.verdict);
      if (err) throw new OpsError('invalid', err);
      this.journal(l, `${this.f.verdict === 'approved' ? 'approved' : this.f.verdict === 'changes' ? 'asked for changes on' : 'replied on'} ${threadLabel(t)}: ${text}`);
      return ok(`Sent on ${threadLabel(t)}.`);
    }
    const msgs = await new Promise<{ fromName: string; text: string; verdict: string; createdAt: number }[]>((resolve) => {
      let un: () => void = () => {};
      const timer = setTimeout(() => {
        un();
        resolve([]);
      }, LOAD_TIMEOUT_MS);
      un = l.engine.subscribeThreadMessages(t.id, (m) => {
        clearTimeout(timer);
        queueMicrotask(() => un());
        resolve(m);
      });
    });
    const head = `${threadLabel(t)} · ${t.kind === 'review' ? `review of ${t.prUrl}` : 'follow-up'} · with ${t.participantNames.join(', ')}${t.status === 'closed' ? ' · closed' : ''}`;
    const body = msgs.map((m) => `${m.fromName}${m.verdict ? ` [${m.verdict}]` : ''}: ${m.text}`).join('\n');
    return ok(`${head}\n${body}`, {
      thread: threadJson(t, false),
      messages: msgs.map((m) => ({ from: m.fromName, text: m.text, verdict: m.verdict, at: m.createdAt, untrusted: ['text'] })),
    });
  }

  private async feed(l: Loaded): Promise<CliResult> {
    const s = this.d.store.settings();
    const since = s.cliSeenAt[l.team.id] ?? l.backend.serverNow() - 86_400_000;
    const { events } = teamEvents(l.engine.state, l.me, since);
    const newest = events.reduce((m, e) => Math.max(m, e.at), since - 1);
    this.d.store.updateSettings((cur) => ({ cliSeenAt: { ...cur.cliSeenAt, [l.team.id]: Math.max(cur.cliSeenAt[l.team.id] ?? 0, newest + 1) } }));
    const line = (e: (typeof events)[number]) => (e.who ? `${e.who}: ${e.text}` : e.text);
    const text = events.length ? `New in ${l.team.name}:\n${events.map((e) => ` ${line(e)}`).join('\n')}` : `Nothing new in ${l.team.name}.`;
    return ok(text, { events: events.map((e) => ({ at: e.at, kind: e.kind, who: e.who, text: e.text, meta: e.meta ?? '', untrusted: ['text'] })) });
  }

  // ───────────────────────── inbox and approvals

  private async inbox(l: Loaded): Promise<CliResult> {
    const s = l.engine.state;
    const items = buildInbox({ me: l.me, tasks: s.tasks, requests: s.requests, threads: s.threads }, this.d.store.settings().threadsSeen);
    const text = items.length
      ? `Waiting for you in ${l.team.name}:\n${items.map((i, n) => ` ${n + 1}. ${i.summary}  [${i.id}]`).join('\n')}`
      : `Nothing is waiting for you in ${l.team.name}.`;
    return ok(text, { items: items.map((i) => ({ ...i, untrusted: ['text', 'summary'] })) });
  }

  /** Never pays: it returns a link for the person to open themself. */
  private async plan(l: Loaded, words: string[]): Promise<CliResult> {
    const req = parsePlanWords(words);
    if ('error' in req) throw usage(req.error.replace(/\/plan/g, 'crewai plan'));
    const r = await runPlan(l.view, l.team.name, req);
    const b = r.info.billing;
    return ok(r.text.replace(/\/plan/g, 'crewai plan'), {
      plan: {
        name: planLabel(b).toLowerCase(), paid: isPaid(b), status: b?.status ?? null, seats: memberLimit(b), interval: b?.interval || null,
        renewsOrEnds: b?.currentPeriodEnd || null, cancelAtPeriodEnd: b?.cancelAtPeriodEnd ?? false, provider: b?.provider || null,
      },
      members: r.info.members, questionsThisMonth: r.info.questions, questionLimit: questionLimit(b),
      myPlan: r.info.account
        ? {
          name: r.info.account.plan, status: r.info.account.status, teams: r.info.account.teams.length, teamsLimit: r.info.account.teamsLimit,
          membersPerTeam: r.info.account.membersPerTeam, freeMonthEnds: r.info.account.trialEnd || null,
          renewsOrEnds: r.info.account.currentPeriodEnd || null, cancelAtPeriodEnd: r.info.account.cancelAtPeriodEnd,
        }
        : null,
      ...(r.url ? { url: r.url, note: 'Show this link to the person. Do not open it or pay on their behalf.' } : {}),
    });
  }

  private async decide(l: Loaded, what: 'approve' | 'decline', raw: string): Promise<CliResult> {
    const r = this.findRequest(l, raw);
    if (r.targetUid !== l.me.uid) throw new OpsError('permission-denied', 'That question was not sent to you.');
    if (r.status !== 'pending') throw new OpsError('gone', `${r.askerName}'s question is already ${r.status}.`);
    if (what === 'decline') {
      await l.engine.decideConsent(r.id, 'decline', this.via);
      this.journal(l, `declined ${r.askerName}'s question`);
      return ok(`Declined ${r.askerName}'s question.`, { request: requestJson({ ...r, status: 'declined' }) });
    }
    const choice = this.f.for7 ? 'always' : 'once';
    const forHow = choice === 'always' ? ' and will allow their questions without asking for 7 days' : ' once';
    const done = () => {
      const cur = l.engine.state.requests.find((x) => x.id === r.id);
      return !!cur && TERMINAL_REQUEST.has(cur.status);
    };

    if (l.engine.claimResponder()) {
      // No crewai window is answering, so answer here, from this folder.
      const project = l.me.project;
      if (!this.f.here && project && project !== basename(this.d.folder)) {
        throw new OpsError('wrong-folder', `${r.askerName} asked about ${project}, but this runs in ${basename(this.d.folder)}. Run the command from the ${project} folder, or add --here to answer from this folder instead.`);
      }
      if ((await this.d.runner.detect()).length === 0) {
        throw new OpsError('no-agent', 'No coding agent (Codex or Claude Code) was found on this laptop, so the question cannot be answered. It is still waiting.');
      }
      await l.engine.decideConsent(r.id, choice, this.via);
      this.journal(l, `allowed ${r.askerName}'s question${forHow}`);
      await l.engine.whenIdle();
      await until(done, 10_000, this.poll);
      const cur = l.engine.state.requests.find((x) => x.id === r.id) ?? r;
      const result = cur.status === 'answered'
        ? `Allowed ${r.askerName}'s question${forHow}. Your ${cur.agent || 'agent'} answered it from ${basename(this.d.folder)} and the answer was sent (best effort, not sandboxed).`
        : cur.status === 'failed'
          ? `Allowed ${r.askerName}'s question, but your agent couldn't answer${cur.error ? `: ${cur.error}` : '.'}`
          : `Allowed ${r.askerName}'s question${forHow}. The answer is still being sent.`;
      return ok(result, { request: requestJson(cur), answeredBy: 'command' });
    }

    // An open crewai window answers questions on this laptop; hand the decision to it.
    this.d.store.appendApproval({ requestId: r.id, teamId: l.team.id, choice, at: Date.now(), via: this.via });
    this.journal(l, `allowed ${r.askerName}'s question${forHow}`);
    const started = () => {
      const cur = l.engine.state.requests.find((x) => x.id === r.id);
      return !!cur && cur.status !== 'pending';
    };
    await until(this.f.wait ? done : started, (this.f.wait ?? 20) * 1000, this.poll);
    const cur = l.engine.state.requests.find((x) => x.id === r.id) ?? r;
    const result = cur.status === 'pending'
      ? `Allowed ${r.askerName}'s question${forHow}. The open crewai window will answer it shortly.`
      : cur.status === 'answered'
        ? `Allowed ${r.askerName}'s question${forHow}. The open crewai window answered it and sent the answer.`
        : `Allowed ${r.askerName}'s question${forHow}. The open crewai window is answering it.`;
    return ok(result, { request: requestJson(cur), answeredBy: 'window' });
  }
}
