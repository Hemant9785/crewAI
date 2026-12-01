import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeRunner } from './agents.js';
import { runCli } from './cliRun.js';
import { parseInput, parsePlanWords } from './commands.js';
import { LocalStore } from './config.js';
import { Engine } from './engine.js';
import { MemoryStore } from './memoryBackend.js';
import { cleanBillingUrl } from './firebaseConfig.js';
import type { Billing, Team } from './types.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'crewai-plan-'));
  dirs.push(d);
  return d;
};
const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.stop()));
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

const PAID: Billing = {
  plan: 'team', status: 'active', seats: 10, interval: 'month', currentPeriodEnd: Date.parse('2027-01-01T00:00:00Z'),
  cancelAtPeriodEnd: false, provider: 'paddle',
};

async function world() {
  const clock = { t: Date.parse('2026-12-10T10:00:00Z') };
  const cloud = new MemoryStore(() => clock.t);
  let team: Team | null = null;
  let boss: ReturnType<MemoryStore['backendFor']> | null = null;
  async function person(name: string) {
    const backend = cloud.backendFor(`u-${name}`);
    if (!team) {
      boss = backend;
      team = await backend.createTeam('Acme', name);
    } else {
      await backend.joinTeam((await boss!.createInvite(team.id)).code, name);
    }
    const local = new LocalStore(tmp());
    const engine = new Engine({ backend, store: local, runner: fakeRunner(['codex'], () => 'x'), folder: tmp(), now: () => clock.t, tickMs: 0, heartbeatMs: 0 });
    engines.push(engine);
    await engine.start(team);
    engine.attach(local.newSession(tmp(), clock.t), clock.t);
    return { engine, local, backend };
  }
  const boss1 = await person('Boss');
  const ann = await person('Ann');
  return { cloud, clock, team: team!, boss: boss1, ann, person };
}
const last = (e: Engine) => e.state.entries.at(-1)!.text;

describe('/plan parsing', () => {
  it('reads plans, seats and billing period in any order, and refuses anything else', () => {
    expect(parsePlanWords([])).toEqual({ sub: 'show' });
    expect(parsePlanWords(['upgrade', '12', 'Business', 'yearly'])).toEqual({ sub: 'upgrade', plan: 'business', seats: 12, interval: 'year' });
    expect(parsePlanWords(['seats', '8'])).toEqual({ sub: 'seats', seats: 8 });
    expect(parsePlanWords(['manage'])).toEqual({ sub: 'manage' });
    expect(parsePlanWords(['seats'])).toHaveProperty('error');
    expect(parsePlanWords(['seats', '-1'])).toHaveProperty('error');
    expect(parsePlanWords(['upgrade', 'gold'])).toHaveProperty('error');
    expect(parsePlanWords(['manage', 'now'])).toHaveProperty('error');
    expect(parsePlanWords(['cancel'])).toHaveProperty('error');
    expect(parseInput('/plan upgrade 99999')).toMatchObject({ kind: 'error' });
  });

  it('accepts only https billing addresses (http only for localhost)', () => {
    expect(cleanBillingUrl('https://billing.repobridge.app/')).toBe('https://billing.repobridge.app');
    expect(cleanBillingUrl('http://localhost:3000')).toBe('http://localhost:3000');
    expect(cleanBillingUrl('http://billing.repobridge.app')).toBeUndefined();
    expect(cleanBillingUrl('javascript:alert(1)')).toBeUndefined();
    expect(cleanBillingUrl('https://x.app/a b')).toBeUndefined();
    expect(cleanBillingUrl(undefined)).toBeUndefined();
  });
});

describe('/plan in the chat window', () => {
  it('shows the Free plan and its limits to everyone, with upgrade help only for managers', async () => {
    const w = await world();
    await w.boss.engine.submit('/plan');
    expect(last(w.boss.engine)).toContain('Acme · Free plan');
    expect(last(w.boss.engine)).toContain('Members: 2 of 3');
    expect(last(w.boss.engine)).toContain('Teammate questions this month: 0 of 50');
    expect(last(w.boss.engine)).toContain('/plan upgrade');
    await w.ann.engine.submit('/plan');
    expect(last(w.ann.engine)).toContain('Only managers can change the plan.');
  });

  it('gives a manager a checkout link to open themself, and refuses members', async () => {
    const w = await world();
    expect(await w.ann.engine.submit('/plan upgrade')).toEqual({ keepDraft: true });
    expect(last(w.ann.engine)).toContain('Only a manager can change the plan');
    await w.boss.engine.submit('/plan upgrade business 12 yearly');
    expect(w.cloud.billingCalls.at(-1)).toMatchObject({ uid: 'u-Boss', action: { kind: 'upgrade', plan: 'business', seats: 12, interval: 'year' } });
    expect(last(w.boss.engine)).toContain('Business plan for 12 seats, billed yearly');
    expect(last(w.boss.engine)).toContain('https://pay.example.test/checkout?');
    // Defaults: Team, monthly, at least 5 seats.
    await w.boss.engine.submit('/plan upgrade');
    expect(w.cloud.billingCalls.at(-1)!.action).toEqual({ kind: 'upgrade', plan: 'team', seats: 5, interval: 'month' });
    // Not fewer seats than members.
    expect(await w.boss.engine.submit('/plan upgrade 1')).toEqual({ keepDraft: true });
    expect(last(w.boss.engine)).toContain('at least 2 seats');
  });

  it('shows the paid plan once the payment is confirmed, then seats and billing management', async () => {
    const w = await world();
    w.cloud.setBilling(w.team.id, PAID);
    await w.boss.engine.submit('/plan');
    expect(last(w.boss.engine)).toContain('Acme · Team plan');
    expect(last(w.boss.engine)).toContain('Members: 2 of 10 paid seats');
    expect(last(w.boss.engine)).toContain('(unlimited)');
    expect(last(w.boss.engine)).toContain('Renews on 2027-01-01 · billed monthly');
    expect(await w.boss.engine.submit('/plan upgrade')).toEqual({ keepDraft: true });
    expect(last(w.boss.engine)).toContain('already has the team plan');
    await w.boss.engine.submit('/plan manage');
    expect(last(w.boss.engine)).toContain('https://pay.example.test/portal');
    await w.boss.engine.submit('/plan seats 12');
    expect(last(w.boss.engine)).toContain('Seats change to 12');

    w.cloud.setBilling(w.team.id, { ...PAID, status: 'past_due' });
    await w.boss.engine.submit('/plan');
    expect(last(w.boss.engine)).toContain('The last payment failed');
    w.cloud.setBilling(w.team.id, { ...PAID, status: 'canceled' });
    await w.boss.engine.submit('/plan');
    expect(last(w.boss.engine)).toContain('Free plan');
    expect(last(w.boss.engine)).toContain('The Team plan ended (canceled)');
  });

  it('explains a full team and a used-up month in words a manager can act on', async () => {
    const w = await world();
    await w.person('Cat');
    expect(await w.boss.engine.submit('/invite')).toEqual({ keepDraft: true });
    expect(last(w.boss.engine)).toContain('Free plan, which has up to 3 members');
    w.cloud.usage.set(`${w.team.id}/2026-12`, 50);
    expect(await w.ann.engine.submit('/read @boss how does auth work?')).toEqual({ keepDraft: true });
    expect(last(w.ann.engine)).toContain('Free teams can ask 50 teammate questions a month');
    // A new month starts the count again.
    w.clock.t = Date.parse('2027-01-01T00:00:01Z');
    expect(await w.ann.engine.submit('/read @boss how does auth work?')).toEqual({ keepDraft: false });
  });
});

describe('crewai plan', () => {
  it('reports the plan as JSON and returns links without opening them', async () => {
    const w = await world();
    const deps = (local: LocalStore, backend: ReturnType<MemoryStore['backendFor']>) => ({
      store: local, connect: async () => backend, runner: fakeRunner(['codex'], () => 'x'), folder: tmp(), env: {}, version: 't', skillVersion: 2, pollMs: 5,
    });
    w.boss.local.useTeam(w.team.id, w.team.name, 'Boss');
    w.ann.local.useTeam(w.team.id, w.team.name, 'Ann');
    const show = await runCli(['plan', '--json'], deps(w.boss.local, w.boss.backend));
    expect(show.json).toMatchObject({ ok: true, plan: { name: 'free', paid: false, seats: 3 }, members: 2, questionsThisMonth: 0, questionLimit: 50 });
    const up = await runCli(['plan', 'upgrade', 'team', '6', '--json'], deps(w.boss.local, w.boss.backend));
    expect(up.json).toMatchObject({ ok: true, url: expect.stringContaining('https://pay.example.test/checkout'), note: expect.stringContaining('Do not open it') });
    expect(up.text).toContain('crewai plan');
    const denied = await runCli(['plan', 'upgrade', '--json'], deps(w.ann.local, w.ann.backend));
    expect(denied).toMatchObject({ code: 1, json: { ok: false, error: 'not-a-manager' } });
    const bad = await runCli(['plan', 'upgrade', 'gold'], deps(w.boss.local, w.boss.backend));
    expect(bad.code).toBe(2);
  });
});
