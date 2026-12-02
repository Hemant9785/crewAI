import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeRunner, type AgentRunner } from './agents.js';
import { detectVia, parseCliArgs } from './cliArgs.js';
import { runCli, type CliResult } from './cliRun.js';
import { LocalStore } from './config.js';
import { Engine } from './engine.js';
import { MemoryStore } from './memoryBackend.js';
import { SKILL_TEXT, SKILL_VERSION } from './skillText.js';

const dirs: string[] = [];
const tmp = (name = 'x') => {
  const d = mkdtempSync(join(tmpdir(), `crewai-cli-${name}-`));
  dirs.push(d);
  return d;
};
const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.stop()));
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

/** One laptop: its own local folder, account and project folder. The window and the command share them. */
function laptop(cloud: MemoryStore, uid: string, opts: { runner?: AgentRunner; project?: string } = {}) {
  const home = tmp(uid);
  const folder = join(home, opts.project ?? 'webapp');
  mkdirSync(folder, { recursive: true });
  const store = new LocalStore(join(home, '.crewai'));
  const runner = opts.runner ?? fakeRunner(['codex'], (q) => `${uid} codex says: ${q}`);
  const cliIn = (dir: string, line: string, env: Record<string, string> = { CLAUDECODE: '1' }): Promise<CliResult> =>
    runCli(split(line), {
      store, runner, folder: dir, env, version: 'test', skillVersion: SKILL_VERSION, pollMs: 5,
      connect: async () => cloud.backendFor(uid),
    });
  const cli = (line: string, env?: Record<string, string>) => cliIn(folder, line, env);
  /** The crewai chat window on this laptop. */
  async function window() {
    const s = store.settings();
    const backend = cloud.backendFor(uid);
    const team = (await backend.getTeam(s.teamId))!;
    const engine = new Engine({ backend, store, runner, folder, tickMs: 0, heartbeatMs: 0 });
    engines.push(engine);
    await engine.start(team);
    engine.attach(store.newSession(folder, backend.serverNow()), backend.serverNow() - 1000);
    return engine;
  }
  return { uid, store, folder, runner, cli, cliIn, window };
}

/** Splits like a shell would for simple quoted arguments. */
function split(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/"([^"]*)"|(\S+)/g)) out.push(m[1] ?? m[2]!);
  return out;
}

async function team() {
  const cloud = new MemoryStore(Date.now, { unlimited: true });
  const hemant = laptop(cloud, 'hemant');
  const priya = laptop(cloud, 'priya');
  expect((await hemant.cli('team create "Apollo" --as Hemant')).code).toBe(0);
  const inv = await hemant.cli('invite --json');
  const code = String(inv.json.code);
  expect((await priya.cli(`team join ${code.slice(0, 3)} ${code.slice(3)} --as Priya`)).code).toBe(0);
  return { cloud, hemant, priya };
}

/** Run a command while the window keeps ticking, as it would on its own timer. */
async function whileTicking(e: Engine, p: Promise<CliResult>): Promise<CliResult> {
  let done = false;
  const out = p.finally(() => {
    done = true;
  });
  while (!done) {
    await e.tick();
    await new Promise((r) => setTimeout(r, 5));
  }
  return out;
}

describe('crewai command: teams', () => {
  it('creates a team, invites with a code, joins, lists and switches', async () => {
    const { hemant, priya } = await team();
    expect(hemant.store.settings()).toMatchObject({ teamName: 'Apollo', displayName: 'Hemant' });
    expect(priya.store.settings().teamName).toBe('Apollo');

    const list = await priya.cli('team list --json');
    expect(list.json.teams).toEqual([expect.objectContaining({ name: 'Apollo', role: 'member', as: 'Priya', current: true })]);

    await hemant.cli('team create Zeus');
    expect(hemant.store.settings().teamName).toBe('Zeus');
    const switched = await hemant.cli('team switch apollo');
    expect(switched.text).toBe('Switched this laptop to Apollo.');
    expect(hemant.store.settings()).toMatchObject({ teamName: 'Apollo', displayName: 'Hemant' });
    expect(hemant.store.settings().pastTeams.map((t) => t.teamName)).toEqual(['Zeus']);

    const members = await hemant.cli('team members --json');
    expect((members.json.members as { name: string; role: string }[]).map((m) => `${m.name}:${m.role}`)).toEqual(['Hemant:owner', 'Priya:member']);
  });

  it('explains what is missing instead of guessing', async () => {
    const cloud = new MemoryStore(Date.now, { unlimited: true });
    const a = laptop(cloud, 'a');
    expect((await a.cli('team create Apollo')).json).toMatchObject({ ok: false, error: 'needs-name' });
    expect((await a.cli('tasks')).json).toMatchObject({ ok: false, error: 'no-team' });
    expect((await a.cli('team join 12345 --as A')).json).toMatchObject({ error: 'invalid-code' });
    expect((await a.cli('team join 000000 --as A')).json).toMatchObject({ error: 'invalid-code' });
    expect((await a.cli('team switch nowhere')).json).toMatchObject({ error: 'not-found' });
    expect((await a.cli('frobnicate')).code).toBe(2);
    expect((await a.cli('tasks --bogus')).json).toMatchObject({ ok: false, error: 'usage' });
    expect((await a.cli('status --json')).json).toMatchObject({ ok: true, team: null });
  });

  it('only managers invite; leaving, removing and promoting need --yes', async () => {
    const { hemant, priya } = await team();
    expect((await priya.cli('invite')).json).toMatchObject({ error: 'not-a-manager' });
    expect((await hemant.cli('team remove @priya')).json).toMatchObject({ error: 'needs-confirmation' });
    expect((await priya.cli('team leave')).json).toMatchObject({ error: 'needs-confirmation' });
    const owner = await hemant.cli('team leave');
    expect(owner.text).toContain('closes it for everyone');
    expect((await hemant.cli('team promote @priya --yes')).code).toBe(0);
    expect((await priya.cli('invite')).code).toBe(0);
    expect((await hemant.cli('team leave --yes')).text).toBe('You closed Apollo. It is no longer active for anyone.');
    expect((await priya.cli('tasks')).json).toMatchObject({ error: 'team-closed' });
    expect((await priya.cli('team list --json')).json.teams).toEqual([expect.objectContaining({ name: 'Apollo', role: 'closed' })]);
  });
});

describe('crewai command: the same team in the window', () => {
  it('shows tasks and messages created by the agent in the open window, marked with who ran them', async () => {
    const { hemant, priya } = await team();
    const win = await hemant.window();

    const made = await hemant.cli('task @pri "Fix the login bug" --json');
    expect(made.json.tasks).toEqual([expect.objectContaining({ ref: 'T-1', assignee: 'Priya', statusLabel: 'to do' })]);
    await hemant.cli('broadcast Deploy is out');
    await win.tick();

    const entries = win.state.entries.map((e) => `${e.kind}|${e.text}|${e.meta ?? ''}`);
    expect(entries).toContain('you|/task @Priya Fix the login bug|via Claude Code');
    expect(entries).toContain('task|You assigned T-1 to Priya: Fix the login bug|');
    expect(entries).toContain('broadcast|Deploy is out|');
    // Each journal line is shown once, however often the window looks.
    await win.tick();
    expect(win.state.entries.filter((e) => e.text === '/task @Priya Fix the login bug')).toHaveLength(1);

    const inbox = await priya.cli('inbox --json');
    expect(inbox.json.items).toEqual([expect.objectContaining({ type: 'task', taskNum: 1, actions: ['start', 'done', 'help', 'cancel'] })]);
    await priya.cli('task start T-1', { CODEX_THREAD_ID: 'x' });
    expect((await priya.cli('task done t1')).text).toBe('T-1 done — the team was told.');
    expect((await priya.cli('task done T-1')).text).toBe('T-1 is already done.');
    expect((await priya.cli('task done T-9')).json).toMatchObject({ error: 'not-found' });
    await win.tick();
    expect(win.state.entries.some((e) => e.kind === 'broadcast' && e.text.startsWith('✓ T-1 done by Priya'))).toBe(true);
  });

  it('tells the open window when the command switched teams, without moving it', async () => {
    const { hemant } = await team();
    const win = await hemant.window();
    await hemant.cli('team create Zeus');
    await win.tick();
    expect(win.state.team!.name).toBe('Apollo');
    expect(win.state.entries.at(-1)!.text).toContain('This laptop was switched to Zeus');
  });

  it('keeps its own feed position and never marks things seen for the window', async () => {
    const { hemant, priya } = await team();
    await priya.cli('broadcast hello');
    const before = hemant.store.settings().answersSeenAt;
    const first = await hemant.cli('feed --json');
    expect((first.json.events as { text: string }[]).map((e) => e.text)).toContain('hello');
    expect((await hemant.cli('feed')).text).toBe('Nothing new in Apollo.');
    expect(hemant.store.settings().answersSeenAt).toEqual(before);
  });
});

describe('crewai command: inbox and approvals', () => {
  async function asked() {
    const t = await team();
    const read = await t.hemant.cli('read @priya "How is the session refreshed?" --json');
    expect(read.json).toMatchObject({ ok: true, request: { status: 'pending', target: 'Priya' } });
    const inbox = await t.priya.cli('inbox --json');
    const item = (inbox.json.items as { id: string; type: string; from: string }[])[0]!;
    expect(item).toMatchObject({ type: 'approval', from: 'Hemant' });
    return { ...t, item };
  }

  it('answers from this folder when the person approves and no window is open', async () => {
    const { hemant, priya, item } = await asked();
    const res = await priya.cli(`approve ${item.id}`);
    expect(res.code).toBe(0);
    expect(res.text).toContain('Your codex answered it from webapp');
    expect(priya.store.responderHeld()).toBe(false);
    const answer = await hemant.cli('requests --json');
    expect(answer.json.requests).toEqual([expect.objectContaining({ status: 'answered', answer: 'priya codex says: How is the session refreshed?' })]);
    expect((await priya.cli('inbox --json')).json.items).toEqual([]);
    expect((await priya.cli(`approve ${item.id}`)).json).toMatchObject({ error: 'gone' });
  });

  it('follows up with more or read --followup, as numbered turns of one conversation', async () => {
    const { hemant, priya, item } = await asked();
    await priya.cli(`approve ${item.id}`);
    const first = ((await hemant.cli('requests --json')).json.requests as { id: string }[])[0]!;
    expect(first).toMatchObject({ turn: 1, followsUp: null, conversation: first.id, status: 'answered' });
    const answered = await hemant.cli(`request ${first.id}`);
    expect(answered.text).toContain(`crewai read --followup ${first.id}`);

    const more = await hemant.cli('more @priya "And when does it expire?" --json');
    expect(more.json).toMatchObject({ ok: true, request: { turn: 2, followsUp: first.id, conversation: first.id, status: 'pending', target: 'Priya' } });
    // A follow-up that is still open blocks the next one.
    expect((await hemant.cli('more "And then?" --json')).json).toMatchObject({ ok: false, error: 'conflict' });
    const second = (more.json.request as { id: string }).id;
    const inbox = (await priya.cli('inbox --json')).json.items as { id: string; type: string }[];
    expect(inbox).toEqual([expect.objectContaining({ id: `req:${second}`, type: 'approval', summary: expect.stringContaining('Hemant follows up (question 2) about webapp') })]);
    await priya.cli(`approve req:${second}`);

    const third = await hemant.cli(`read --followup ${second} "Who calls refresh?" --json`);
    expect(third.json).toMatchObject({ ok: true, request: { turn: 3, followsUp: second, conversation: first.id } });
    // Only my own answered questions can be followed up.
    expect((await priya.cli(`read --followup ${second} "mine?" --json`)).json).toMatchObject({ ok: false });
    expect((await hemant.cli(`read --followup ${(third.json.request as { id: string }).id} "too soon" --json`)).json).toMatchObject({ ok: false, error: 'conflict' });
    expect((await hemant.cli('read --followup nope "x" --json')).json).toMatchObject({ ok: false, error: 'gone' });
  });

  it('hands the approval to the open window, which answers once and clears its card', async () => {
    const { hemant, priya, item } = await asked();
    const win = await priya.window();
    expect(win.state.attention[0]).toMatchObject({ type: 'consent' });

    const res = await whileTicking(win, priya.cli(`approve ${item.id} --for-7-days --wait 5`));
    expect(res.json).toMatchObject({ ok: true, answeredBy: 'window', request: { status: 'answered' } });
    expect(win.state.attention).toEqual([]);
    expect(win.state.entries.map((e) => e.text)).toContain("You allowed Hemant's question (via Claude Code), and will allow their questions without asking for 7 days.");
    expect((priya.runner as ReturnType<typeof fakeRunner>).calls).toHaveLength(1);
    expect(priya.store.isAlwaysAllowed(priya.store.settings().teamId, 'hemant')).toBe(true);
    await win.tick();
    expect((priya.runner as ReturnType<typeof fakeRunner>).calls).toHaveLength(1);
    expect((await hemant.cli('requests --json')).json.requests).toEqual([expect.objectContaining({ status: 'answered' })]);
  });

  it('declines, and refuses questions that are not for this person or already handled', async () => {
    const { hemant, priya, item } = await asked();
    expect((await hemant.cli(`approve ${item.id}`)).json).toMatchObject({ error: 'permission-denied' });
    expect((await priya.cli('approve req:nope')).json).toMatchObject({ error: 'gone' });
    expect((await priya.cli(`decline ${item.id}`)).code).toBe(0);
    expect((await hemant.cli('requests --json')).json.requests).toEqual([expect.objectContaining({ status: 'declined' })]);
    expect((await priya.cli(`approve ${item.id}`)).json).toMatchObject({ error: 'gone' });
  });

  it('will not answer about a different project than the one the question was sent to', async () => {
    const { priya, item } = await asked();
    // Priya's window was last open in "webapp", so teammates see and ask about "webapp".
    const win = await priya.window();
    await win.stop();
    const other = join(priya.folder, '..', 'docs-site');
    mkdirSync(other, { recursive: true });
    const res = await priya.cliIn(other, `approve ${item.id}`);
    expect(res.json).toMatchObject({ error: 'wrong-folder' });
    expect(res.text).toContain('asked about webapp');
    expect((await priya.cliIn(other, `approve ${item.id} --here`)).text).toContain('answered it from docs-site');
  });

  it('reports a missing coding agent instead of approving', async () => {
    const cloud = new MemoryStore(Date.now, { unlimited: true });
    const hemant = laptop(cloud, 'hemant');
    const priya = laptop(cloud, 'priya', { runner: fakeRunner([], () => '') });
    await hemant.cli('team create Apollo --as Hemant');
    const code = String((await hemant.cli('invite --json')).json.code);
    await priya.cli(`team join ${code} --as Priya`);
    await hemant.cli('read @priya "why?"');
    const id = String(((await priya.cli('inbox --json')).json.items as { id: string }[])[0]!.id);
    expect((await priya.cli(`approve ${id}`)).json).toMatchObject({ error: 'no-agent' });
    expect((await priya.cli('inbox --json')).json.items).toHaveLength(1);
  });
});

describe('crewai command: arguments and skill', () => {
  it('parses flags, values and text that starts with dashes', () => {
    expect(parseCliArgs(['broadcast', '--json', '--', '--not a flag'])).toEqual({
      words: ['broadcast', '--not a flag'], flags: expect.objectContaining({ json: true }),
    });
    expect(parseCliArgs(['read', '@a', 'q', '--wait', '30'])).toMatchObject({ flags: { wait: 30 } });
    expect(parseCliArgs(['x', '--wait', 'soon'])).toHaveProperty('error');
    expect(parseCliArgs(['x', '--verdict', 'lgtm'])).toHaveProperty('error');
    expect(parseCliArgs(['x', '--team'])).toHaveProperty('error');
    expect(parseCliArgs(['x', '--json=1'])).toHaveProperty('error');
    expect(parseCliArgs(['x', '--once', '--for-7-days'])).toHaveProperty('error');
  });

  it('names who ran a command', () => {
    expect(detectVia({ CLAUDECODE: '1' })).toBe('Claude Code');
    expect(detectVia({ CODEX_THREAD_ID: 'x' })).toBe('Codex');
    expect(detectVia({ CODEX_HOME: '/x' })).toBe('the crewai command');
    expect(detectVia({ CLAUDECODE: '1' }, 'Cursor')).toBe('Cursor');
  });

  it('embeds the current skill file', () => {
    const md = readFileSync(new URL('../skill/crewai/SKILL.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(SKILL_TEXT, 'run npm run skill:embed after editing SKILL.md').toBe(md);
    expect(SKILL_VERSION).toBeGreaterThan(0);
  });
});
