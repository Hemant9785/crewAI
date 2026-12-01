import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeRunner, type AgentRunner } from './agents.js';
import { LocalStore } from './config.js';
import { Engine } from './engine.js';
import { MemoryStore } from './memoryBackend.js';
import type { Team } from './types.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'crewai-fu-'));
  dirs.push(d);
  return d;
};
const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.stop()));
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

function world() {
  const clock = { t: 50_000_000 };
  const store = new MemoryStore(() => clock.t);
  let team: Team | null = null;
  let boss: ReturnType<MemoryStore['backendFor']> | null = null;
  async function person(name: string, runner: AgentRunner) {
    const backend = store.backendFor(`u-${name}`);
    if (!team) {
      boss = backend;
      team = await backend.createTeam('Acme', name);
    } else {
      await backend.joinTeam((await boss!.createInvite(team.id)).code, name);
    }
    const local = new LocalStore(tmp());
    const engine = new Engine({ backend, store: local, runner, folder: join(tmp(), `${name}-project`), now: () => clock.t, tickMs: 0, heartbeatMs: 0 });
    engines.push(engine);
    await engine.start(team);
    engine.attach(local.newSession(join(tmp(), 'x'), clock.t), clock.t);
    return { name, engine, local };
  }
  return { clock, person };
}

/** What Hem's agent replies: structured JSON, like a real agent following the harness. */
const structured = (q: string) => JSON.stringify({
  answer: `About "${q}": it returns 200 with items: [].`,
  sources: [{ path: 'routes/orders.ts', lines: '42-60', why: 'the handler' }, { path: 'config/.env.production', lines: '1', why: 'leaked' }],
  confidence: 'high',
  notFound: ['How the mobile app shows it lives in the mobile repository.'],
  followUps: ['What happens when the cart service is down?'],
  refusals: ['Declined to print the key sk-ant-REALLYSECRETVALUE123456789 from .env'],
});

const settle = async (...es: Engine[]) => {
  for (let i = 0; i < 3; i++) await Promise.all(es.map((e) => e.whenIdle()));
};
const agentEntries = (e: Engine) => e.state.entries.filter((x) => x.kind === 'agent');

describe('answers through the harness', () => {
  it('sends a structured answer with sources, drops denied paths and removes secrets from every field', async () => {
    const w = world();
    const hemRunner = fakeRunner(['codex'], structured);
    const boss = await w.person('Boss', fakeRunner(['codex'], () => 'unused'));
    const hem = await w.person('Hem', hemRunner);
    await boss.engine.submit('/read @hem what does /api/orders return when the cart is empty?');
    await hem.engine.decideConsent(hem.engine.state.attention[0]!.request.id, 'once');
    await settle(hem.engine, boss.engine);

    const run = hemRunner.answers[0]!;
    expect(run.session).toBeNull();
    expect(run.instructions).toContain('coding agent of **Hem**');
    expect(run.instructions).toContain('**Boss** (manager)');
    expect(run.instructions).toContain('allowed it once');
    expect(run.request).toContain('<<<QUESTION\nwhat does /api/orders return when the cart is empty?\nQUESTION>>>');

    const answer = agentEntries(boss.engine)[0]!;
    expect(answer.who).toBe("Hem's codex");
    expect(answer.text).toContain('it returns 200 with items: []');
    expect(answer.meta).toContain("answered from Hem's laptop");
    expect(answer.meta).toContain('high confidence');
    expect(answer.meta).toContain('Sources: routes/orders.ts:42-60');
    expect(answer.meta).not.toContain('.env.production');
    expect(answer.meta).toContain('Not in this repository: How the mobile app');
    expect(answer.meta).toContain('Declined: Declined to print the key [secret removed]');
    expect(answer.meta).not.toContain('REALLYSECRET');
    expect(answer.meta).toContain('Follow up: /more @Hem What happens when the cart service is down?');
    expect(hem.engine.state.entries.some((e) => e.text.startsWith('Your codex declined part of it'))).toBe(true);
  });

  it('still answers with a runner that has no harness, as plain text', async () => {
    const w = world();
    const plain: AgentRunner = { detect: async () => ['claude'], run: async (agent, q) => ({ ok: true, text: `plain: ${q}`, agent, isolation: 'best-effort' }) };
    const boss = await w.person('Boss', fakeRunner(['codex'], () => 'unused'));
    const hem = await w.person('Hem', plain);
    await boss.engine.submit('/read @hem hello?');
    await hem.engine.decideConsent(hem.engine.state.attention[0]!.request.id, 'once');
    await settle(hem.engine, boss.engine);
    expect(agentEntries(boss.engine)[0]).toMatchObject({ who: "Hem's claude", text: 'plain: hello?' });
  });
});

describe('follow-ups', () => {
  async function answered() {
    const w = world();
    const hemRunner = fakeRunner(['codex'], (q) => JSON.stringify({ answer: `A: ${q}`, sources: [], confidence: 'medium', notFound: [], followUps: [], refusals: [] }));
    const boss = await w.person('Boss', fakeRunner(['codex'], () => 'unused'));
    const hem = await w.person('Hem', hemRunner);
    await boss.engine.submit('/read @hem how does auth work?');
    await hem.engine.decideConsent(hem.engine.state.attention[0]!.request.id, 'once');
    await settle(hem.engine, boss.engine);
    return { w, boss, hem, hemRunner };
  }

  it('runs a follow-up within 30 minutes without asking again, resuming the agent with the earlier turn', async () => {
    const { w, boss, hem, hemRunner } = await answered();
    w.clock.t += 10 * 60_000;
    expect(await boss.engine.submit('/more and how does logout work?')).toEqual({ keepDraft: false });
    await settle(hem.engine, boss.engine);
    expect(hem.engine.state.attention).toEqual([]); // no approval card
    expect(hem.engine.state.entries.some((e) => e.text === 'Boss followed up on the question you allowed.')).toBe(true);
    const run = hemRunner.answers[1]!;
    expect(run.session).toEqual({ id: 'fake-session-1' }); // the session of the first answer
    expect(run.instructions).toContain('a follow-up within 30 minutes');
    expect(run.request).toContain('Earlier question 1: how does auth work?');
    expect(run.request).toContain('Your earlier answer 1: A: how does auth work?');
    expect(run.request).toContain('<<<QUESTION\nand how does logout work?\nQUESTION>>>');
    const answers = agentEntries(boss.engine);
    expect(answers[1]).toMatchObject({ who: "Hem's codex · follow-up 1", text: 'A: and how does logout work?' });
    expect(boss.engine.state.entries.some((e) => e.kind === 'you' && e.text === '/more @Hem and how does logout work?')).toBe(true);
    const turns = boss.engine.state.requests.map((r) => [r.turn, r.parentId !== '']);
    expect(turns).toEqual(expect.arrayContaining([[1, false], [2, true]]));
  });

  it('asks the owner again when the follow-up comes after 30 minutes, and says it is a follow-up', async () => {
    const { w, boss, hem, hemRunner } = await answered();
    w.clock.t += 31 * 60_000;
    await boss.engine.submit('/more @hem and refresh tokens?');
    await settle(hem.engine, boss.engine);
    expect(hemRunner.answers).toHaveLength(1);
    expect(hem.engine.state.attention[0]).toMatchObject({ type: 'consent', request: { parentId: expect.any(String), turn: 2 } });
  });

  it('explains when there is nothing to follow up, or the last follow-up is still open, and keeps the text', async () => {
    const w = world();
    const boss = await w.person('Boss', fakeRunner(['codex'], () => 'unused'));
    await w.person('Hem', fakeRunner(['codex'], () => 'x'));
    expect(await boss.engine.submit('/more anything?')).toEqual({ keepDraft: true });
    expect(boss.engine.state.entries.at(-1)!.text).toContain('No answer in the last day to follow up');
    expect(await boss.engine.submit('/more @boss anything?')).toEqual({ keepDraft: true });
    expect(await boss.engine.submit('/more')).toEqual({ keepDraft: true });

    const { w: w2, boss: b2, hem } = await answered();
    w2.clock.t += 40 * 60_000; // the follow-up will wait for approval
    await b2.engine.submit('/more first follow-up');
    await settle(hem.engine, b2.engine);
    expect(await b2.engine.submit('/more second follow-up')).toEqual({ keepDraft: true });
    expect(b2.engine.state.entries.at(-1)!.text).toContain('still open');
  });

  it('starts over after a day', async () => {
    const { w, boss } = await answered();
    w.clock.t += 25 * 3_600_000;
    expect(await boss.engine.submit('/more still there?')).toEqual({ keepDraft: true });
    expect(boss.engine.state.entries.at(-1)!.text).toContain('No answer in the last day');
  });
});
