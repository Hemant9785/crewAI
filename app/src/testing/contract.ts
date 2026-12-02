import { describe, expect, it } from 'vitest';
import { BackendError, type Backend, type Unsubscribe } from '../backend.js';
import type { Account, Billing, Broadcast, ReadRequest, Task } from '../types.js';

export interface Harness {
  /** A new, signed-in user on the shared service. */
  user(): Promise<Backend>;
  /** Only available when time can be controlled (the in-memory service). */
  advance?: (ms: number) => void;
  done?: () => Promise<void>;
  /** What the billing service writes after a payment (null: back to Free). */
  setBilling?(teamId: string, b: Billing | null): Promise<void>;
  /** Sets this month's question count, as if that many had been asked. */
  setUsage?(teamId: string, questions: number): Promise<void>;
  /** The billing service's write of a person's own plan (Admin SDK on the emulator). */
  setAccount?(uid: string, a: Account | null): Promise<void>;
}

/** A personal Pro plan, so one person may own up to 5 open teams. */
export const PRO: Account = {
  plan: 'pro', status: 'active', teamsLimit: 5, membersPerTeam: 10, teams: [], currentPeriodEnd: 0, cancelAtPeriodEnd: false, trialEnd: 0, provider: 'paddle',
};

/** A paid plan with room for everyone, for tests about other things. */
export const ROOMY: Billing = {
  plan: 'enterprise', status: 'active', seats: 1000, interval: 'year', currentPeriodEnd: 0, cancelAtPeriodEnd: false, provider: 'invoice', ownerUid: '',
};

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof BackendError ? e.code : 'other'));

/** First value that satisfies `ok`. */
export function first<T>(sub: (cb: (v: T) => void) => Unsubscribe, ok: (v: T) => boolean = () => true, ms = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    let un: Unsubscribe = () => {};
    let finished = false;
    const timer = setTimeout(() => {
      finished = true;
      un();
      reject(new Error('timed out waiting for data'));
    }, ms);
    un = sub((v) => {
      if (finished || !ok(v)) return;
      finished = true;
      clearTimeout(timer);
      queueMicrotask(() => un());
      resolve(v);
    });
  });
}

/** Asserts nothing readable arrives (empty lists or errors both count as "no data"). */
export async function noData<T>(sub: (cb: (v: T[]) => void) => Unsubscribe, ms = 500): Promise<void> {
  let got = 0;
  const un = sub((v) => {
    got += v.length;
  });
  await new Promise((r) => setTimeout(r, ms));
  un();
  expect(got).toBe(0);
}

export function runContract(label: string, make: () => Promise<Harness> | Harness): void {
  describe(`backend contract: ${label}`, () => {
    async function setup() {
      const h = await make();
      const boss = await h.user();
      const team = await boss.createTeam('Acme', 'Boss');
      await h.setBilling?.(team.id, ROOMY);
      const join = async (name: string) => {
        const b = await h.user();
        const inv = await boss.createInvite(team.id);
        await b.joinTeam(inv.code, name);
        return b;
      };
      return { h, boss, team, join };
    }

    it('lets a member join once with a valid code', async () => {
      const { h, boss, team } = await setup();
      const inv = await boss.createInvite(team.id);
      expect(inv.code).toMatch(/^\d{6}$/);
      await (await h.user()).joinTeam(inv.code, 'Ann');
      expect(await code((await h.user()).joinTeam(inv.code, 'Bob'))).toBe('conflict');
      await h.done?.();
    });

    it('lists only my own teams, with my role and name, and drops ones I left or was removed from', async () => {
      const { h, boss, team, join } = await setup();
      // Owning two open teams needs a plan that covers more than one.
      await h.setAccount?.(boss.uid, PRO);
      const other = await boss.createTeam('Second', 'Boss2');
      const ann = await join('Ann');
      const bob = await join('Bob');
      const outsider = await h.user();

      const mine = await boss.listMyTeams();
      expect(mine.map((t) => t.team.name).sort()).toEqual(['Acme', 'Second']);
      expect(mine.find((t) => t.team.id === other.id)).toMatchObject({ role: 'manager', name: 'Boss2' });
      expect(await ann.listMyTeams()).toEqual([expect.objectContaining({ role: 'member', name: 'Ann', team: expect.objectContaining({ id: team.id }) })]);
      expect(await outsider.listMyTeams()).toEqual([]);

      await ann.leaveTeam(team.id);
      expect(await ann.listMyTeams()).toEqual([]);
      await boss.removeMember(team.id, bob.uid);
      expect(await bob.listMyTeams()).toEqual([]);
      await h.done?.();
    });

    it('lists a closed team as closed, without membership details', async () => {
      const { h, boss, team, join } = await setup();
      const ann = await join('Ann');
      await boss.closeTeam(team.id);
      const [entry] = await ann.listMyTeams();
      expect(entry!.team.id).toBe(team.id);
      expect(entry!.team.closedAt).toBeTypeOf('number');
      expect(entry!.role).toBeNull();
      await h.done?.();
    });

    it('rejects unknown codes, taken names and bad names', async () => {
      const { h, boss, team } = await setup();
      expect(await code((await h.user()).joinTeam('000000', 'Ann'))).toBe('not-found');
      const inv = await boss.createInvite(team.id);
      expect(await code((await h.user()).joinTeam(inv.code, 'boss'))).toBe('conflict');
      expect(await code((await h.user()).joinTeam(inv.code, 'has space'))).toBe('invalid');
      await h.done?.();
    });

    it('rejects an expired code', async () => {
      const { h, boss, team } = await setup();
      if (!h.advance) return;
      const inv = await boss.createInvite(team.id);
      h.advance(11 * 60_000);
      expect(await code((await h.user()).joinTeam(inv.code, 'Ann'))).toBe('expired');
    });

    it('only managers create invites', async () => {
      const { team, join, h } = await setup();
      const ann = await join('Ann');
      expect(await code(ann.createInvite(team.id))).toBe('permission-denied');
      await h.done?.();
    });

    it('blocks outsiders from writing and from reading team data', async () => {
      const { team, h } = await setup();
      const out = await h.user();
      expect(await code(out.sendBroadcast(team.id, 'hi'))).toBe('permission-denied');
      expect(await code(out.createTasks(team.id, [{ assigneeUid: out.uid, assigneeName: 'X', text: 'x' }]))).not.toBe('ok');
      out.onError = () => {};
      await noData((cb) => out.subscribeBroadcasts(team.id, cb));
      await noData((cb) => out.subscribeMembers(team.id, cb));
      await h.done?.();
    });

    it('numbers tasks and lets only involved people update them', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      const [t1, t2] = await boss.createTasks(team.id, [
        { assigneeUid: ann.uid, assigneeName: 'Ann', text: 'one' },
        { assigneeUid: bob.uid, assigneeName: 'Bob', text: 'two' },
      ]);
      expect([t1!.num, t2!.num]).toEqual([1, 2]);
      await ann.updateTask(team.id, t1!.id, { status: 'done', note: 'shipped' });
      expect(await code(bob.updateTask(team.id, t1!.id, { status: 'done' }))).toBe('permission-denied');
      await boss.updateTask(team.id, t2!.id, { status: 'cancelled' });
      const seen = await first<Task[]>((cb) => bob.subscribeTasks(team.id, cb), (v) => v.length === 2 && v.some((t) => t.status === 'done'));
      expect(seen.find((t) => t.num === 1)).toMatchObject({ status: 'done', note: 'shipped', assigneeName: 'Ann' });
      await h.done?.();
    });

    it('rejects empty and oversized text, and assigning to a stranger', async () => {
      const { team, boss, h } = await setup();
      expect(await code(boss.sendBroadcast(team.id, '   '))).toBe('invalid');
      expect(await code(boss.sendBroadcast(team.id, 'x'.repeat(5000)))).toBe('invalid');
      const stranger = await h.user();
      expect(await code(boss.createTasks(team.id, [{ assigneeUid: stranger.uid, assigneeName: 'Zed', text: 'x' }]))).not.toBe('ok');
      await h.done?.();
    });

    it('delivers broadcasts to members', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      await boss.sendBroadcast(team.id, 'release freeze');
      const seen = await first<Broadcast[]>((cb) => ann.subscribeBroadcasts(team.id, cb), (v) => v.length === 1);
      expect(seen[0]).toMatchObject({ text: 'release freeze', fromName: 'Boss' });
      await h.done?.();
    });

    it('lets only the target answer, and bounds the answer', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      const r = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q' });
      expect(await code(bob.respondRequest(team.id, r.id, { status: 'answered', answer: 'x' }))).not.toBe('ok');
      await ann.respondRequest(team.id, r.id, { status: 'running' });
      await ann.respondRequest(team.id, r.id, { status: 'answered', answer: 'y'.repeat(20000), agent: 'codex' });
      const seen = await first<ReadRequest[]>((cb) => boss.subscribeRequests(team.id, cb), (v) => v[0]?.status === 'answered');
      expect(seen[0]!.answer.length).toBeLessThanOrEqual(8000);
      expect(seen[0]!.agent).toBe('codex');
      await h.done?.();
    });

    it('moves a question to one new owner and blocks the old target', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      const r = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q' });
      await boss.rerouteRequest(team.id, r.id, { uid: bob.uid, name: 'Bob' });
      expect(await code(ann.respondRequest(team.id, r.id, { status: 'answered', answer: 'late' }))).not.toBe('ok');
      const annSees = await first<ReadRequest[]>((cb) => ann.subscribeRequests(team.id, cb), (v) => v.some((x) => x.targetUid === bob.uid));
      expect(annSees[0]).toMatchObject({ targetUid: bob.uid, movedFrom: [ann.uid] });
      await bob.respondRequest(team.id, r.id, { status: 'answered', answer: 'ok' });
      await h.done?.();
    });

    it('cannot move a running question, and a cancelled one stays cancelled', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      const r = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q' });
      await ann.respondRequest(team.id, r.id, { status: 'running' });
      expect(await code(boss.rerouteRequest(team.id, r.id, { uid: bob.uid, name: 'Bob' }))).toBe('conflict');
      await boss.cancelRequest(team.id, r.id);
      expect(await code(ann.respondRequest(team.id, r.id, { status: 'answered', answer: 'x' }))).not.toBe('ok');
      await h.done?.();
    });

    it('follows up an answered question as the next turn of one conversation, with answer details', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const r1 = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'how does auth work?' });
      expect(r1).toMatchObject({ parentId: '', conversationId: '', turn: 1, details: null });
      await ann.respondRequest(team.id, r1.id, {
        status: 'answered', answer: 'tokens', agent: 'codex',
        details: {
          sources: [{ path: 'src/auth.ts', lines: '10-20', why: 'refresh' }, { path: '../../etc/passwd', lines: '', why: 'outside' }],
          confidence: 'high', notFound: [], followUps: ['what about logout?'], refusals: ['declined to print .env'],
          repo: { name: 'api', branch: 'main', commit: 'a1b2c3d', dirty: 2 },
        },
      });
      const seen = await first<ReadRequest[]>((cb) => boss.subscribeRequests(team.id, cb), (v) => v.some((x) => x.id === r1.id && x.status === 'answered'));
      const answered = seen.find((x) => x.id === r1.id)!;
      // Paths outside the repository are dropped before they are stored.
      expect(answered.details?.sources).toEqual([{ path: 'src/auth.ts', lines: '10-20', why: 'refresh' }]);
      expect(answered.details).toMatchObject({ confidence: 'high', refusals: ['declined to print .env'], repo: { branch: 'main', dirty: 2 } });

      const r2 = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'and logout?', parentId: r1.id });
      expect(r2).toMatchObject({ parentId: r1.id, conversationId: r1.id, turn: 2 });
      await ann.respondRequest(team.id, r2.id, { status: 'answered', answer: 'clears it' });
      await first<ReadRequest[]>((cb) => boss.subscribeRequests(team.id, cb), (v) => v.some((x) => x.id === r2.id && x.status === 'answered'));
      const r3 = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'and expiry?', parentId: r2.id });
      expect(r3).toMatchObject({ parentId: r2.id, conversationId: r1.id, turn: 3 });
      const annSees = await first<ReadRequest[]>((cb) => ann.subscribeRequests(team.id, cb), (v) => v.some((x) => x.id === r3.id));
      expect(annSees.find((x) => x.id === r3.id)).toMatchObject({ conversationId: r1.id, turn: 3 });
      await h.done?.();
    });

    it('refuses follow-ups by someone else, to someone else, to unanswered questions, and moving one', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      const r1 = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q1' });
      // Not answered yet.
      expect(await code(boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q2', parentId: r1.id }))).not.toBe('ok');
      await ann.respondRequest(team.id, r1.id, { status: 'answered', answer: 'a1' });
      await first<ReadRequest[]>((cb) => boss.subscribeRequests(team.id, cb), (v) => v.some((x) => x.id === r1.id && x.status === 'answered'));
      // Bob cannot follow up Boss's question, and a follow-up cannot go to someone other than Ann.
      expect(await code(bob.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'mine?', parentId: r1.id }))).not.toBe('ok');
      expect(await code(boss.createRequest(team.id, { targetUid: bob.uid, targetName: 'Bob', question: 'q2', parentId: r1.id }))).not.toBe('ok');
      expect(await code(boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q2', parentId: 'no-such-question' }))).not.toBe('ok');
      const r2 = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q2', parentId: r1.id });
      expect(await code(boss.rerouteRequest(team.id, r2.id, { uid: bob.uid, name: 'Bob' }))).not.toBe('ok');
      // A declined question cannot be followed up.
      await ann.respondRequest(team.id, r2.id, { status: 'declined' });
      await first<ReadRequest[]>((cb) => boss.subscribeRequests(team.id, cb), (v) => v.some((x) => x.id === r2.id && x.status === 'declined'));
      expect(await code(boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q3', parentId: r2.id }))).not.toBe('ok');
      // Only the target attaches details.
      const r3 = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q3' });
      expect(await code(boss.respondRequest(team.id, r3.id, { status: 'answered', answer: 'x', details: { sources: [], confidence: 'high', notFound: [], followUps: [], refusals: [], repo: null } }))).not.toBe('ok');
      await h.done?.();
    });

    it('limits a conversation to ten questions', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      let prev = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q1' });
      for (let turn = 2; turn <= 11; turn++) {
        await ann.respondRequest(team.id, prev.id, { status: 'answered', answer: `a${turn - 1}` });
        const id = prev.id;
        await first<ReadRequest[]>((cb) => boss.subscribeRequests(team.id, cb), (v) => v.some((x) => x.id === id && x.status === 'answered'));
        const next = boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: `q${turn}`, parentId: prev.id });
        if (turn <= 10) prev = await next;
        else expect(await code(next)).not.toBe('ok');
      }
      expect(prev.turn).toBe(10);
      await h.done?.();
    }, 60_000);

    it('hides a question from uninvolved teammates', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'secret question' });
      await noData((cb) => bob.subscribeRequests(team.id, cb));
      await h.done?.();
    });

    it('lets a manager remove someone, which frees their name and revokes access', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      expect(await code(ann.removeMember(team.id, bob.uid))).toBe('permission-denied');
      expect(await code(boss.removeMember(team.id, boss.uid))).toBe('invalid');
      await boss.removeMember(team.id, bob.uid);
      bob.onError = () => {};
      expect(await code(bob.sendBroadcast(team.id, 'still here?'))).toBe('permission-denied');
      expect(await code(bob.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q' }))).toBe('permission-denied');
      // The name is free again for a new person.
      await join('Bob');
      await h.done?.();
    });

    it('lets a member leave and a manager promote, but never removes the owner', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      expect(await code(ann.promoteMember(team.id, bob.uid))).toBe('permission-denied');
      await boss.promoteMember(team.id, ann.uid);
      expect(await code(ann.removeMember(team.id, boss.uid))).toBe('permission-denied');
      await ann.removeMember(team.id, bob.uid);
      expect(await code(boss.leaveTeam(team.id))).toBe('permission-denied');
      await ann.leaveTeam(team.id);
      const left = await first<import('../types.js').Member[]>((cb) => boss.subscribeMembers(team.id, cb), (v) => v.length === 1);
      expect(left.map((m) => m.name)).toEqual(['Boss']);
      await h.done?.();
    });

    it('lets only the owner close a team, and then nobody can use or join it', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const bob = await join('Bob');
      await boss.promoteMember(team.id, ann.uid); // even another manager cannot close it
      await boss.sendBroadcast(team.id, 'before closing');
      const [task] = await boss.createTasks(team.id, [{ assigneeUid: bob.uid, assigneeName: 'Bob', text: 'one' }]);
      const spare = await boss.createInvite(team.id);
      const outsider = await h.user();
      expect(await code(ann.closeTeam(team.id))).toBe('permission-denied');
      expect(await code(bob.closeTeam(team.id))).toBe('permission-denied');
      expect(await code(outsider.closeTeam(team.id))).toBe('permission-denied');

      // A member who is watching hears about it.
      bob.onError = () => {};
      const heard = first<import('../types.js').Team>((cb) => bob.subscribeTeam(team.id, cb), (t) => t.closedAt !== undefined);
      await boss.closeTeam(team.id);
      expect((await heard).name).toBe('Acme');

      // So does one who looks later, the owner included. Strangers still see nothing.
      expect((await ann.getTeam(team.id))?.closedAt).toBeDefined();
      expect((await boss.getTeam(team.id))?.closedAt).toBeDefined();
      expect(await code(outsider.getTeam(team.id))).toBe('permission-denied');

      for (const who of [boss, ann, bob]) {
        who.onError = () => {};
        expect(await code(who.sendBroadcast(team.id, 'still here?'))).toBe('permission-denied');
      }
      // Ann never loaded any of it. (The author's app may still hold its own copy; the rules tests ask the server.)
      await noData<Broadcast>((cb) => ann.subscribeBroadcasts(team.id, cb));
      await noData<Task>((cb) => ann.subscribeTasks(team.id, cb));
      expect(await code(boss.createInvite(team.id))).toBe('permission-denied');
      expect(await code(boss.updateTask(team.id, task!.id, { status: 'done' }))).toBe('permission-denied');
      expect(await code(bob.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'q' }))).toBe('permission-denied');
      expect(await code(outsider.joinTeam(spare.code, 'Late'))).not.toBe('ok');
      // Closing is final.
      expect(await code(boss.closeTeam(team.id))).toBe('permission-denied');
      await h.done?.();
    });

    it('creates tasks for several people all-or-nothing', async () => {
      const { team, join, boss, h } = await setup();
      const ann = await join('Ann');
      const stranger = await h.user();
      expect(await code(boss.createTasks(team.id, [
        { assigneeUid: ann.uid, assigneeName: 'Ann', text: 'one' },
        { assigneeUid: stranger.uid, assigneeName: 'Zed', text: 'two' },
      ]))).not.toBe('ok');
      const [t] = await boss.createTasks(team.id, [{ assigneeUid: ann.uid, assigneeName: 'Ann', text: 'three' }]);
      expect(t!.num).toBe(1);
      const seen = await first<Task[]>((cb) => ann.subscribeTasks(team.id, cb), (v) => v.length >= 1);
      expect(seen.map((x) => x.text)).toEqual(['three']);
      await h.done?.();
    });
  });

  describe(`plan contract: ${label}`, () => {
    async function free() {
      const h = await make();
      const boss = await h.user();
      const team = await boss.createTeam('Acme', 'Boss');
      const join = async (name: string) => {
        const b = await h.user();
        await b.joinTeam((await boss.createInvite(team.id)).code, name);
        return b;
      };
      return { h, boss, team, join };
    }

    it('keeps a Free team to 3 members, counts leaving and removal, and grows with paid seats', async (ctx) => {
      const { h, boss, team, join } = await free();
      if (!h.setBilling) return ctx.skip();
      expect(await boss.getPlan(team.id)).toEqual({ billing: null, account: null, members: 1, questions: 0 });
      const ann = await join('Ann');
      // A code made while there was room still cannot take a seat that is gone.
      const early = await boss.createInvite(team.id);
      await join('Bob');
      expect((await ann.getPlan(team.id)).members).toBe(3);
      expect(await code(boss.createInvite(team.id))).toBe('limit');
      expect(await code((await h.user()).joinTeam(early.code, 'Carl'))).not.toBe('ok');

      await ann.leaveTeam(team.id);
      expect((await boss.getPlan(team.id)).members).toBe(2);
      const dan = await join('Dan');
      await boss.removeMember(team.id, dan.uid);
      expect((await boss.getPlan(team.id)).members).toBe(2);

      const paid: Billing = { plan: 'pro', status: 'active', seats: 4, interval: 'month', currentPeriodEnd: 2_000_000_000_000, cancelAtPeriodEnd: false, provider: 'paddle', ownerUid: boss.uid };
      await h.setBilling!(team.id, paid);
      await join('Eve');
      await join('Fay');
      expect(await boss.getPlan(team.id)).toMatchObject({ billing: paid, members: 4 });
      expect(await code(boss.createInvite(team.id))).toBe('limit');

      // A cancelled plan falls back to Free: nobody is removed, but nobody new can join.
      await h.setBilling!(team.id, { ...paid, status: 'canceled' });
      expect(await code(boss.createInvite(team.id))).toBe('limit');
      expect((await boss.getPlan(team.id)).members).toBe(4);
      await h.done?.();
    });

    it('stops a Free team at 50 questions a month, follow-ups included, and lifts it on a paid plan', async (ctx) => {
      const { h, boss, team, join } = await free();
      if (!h.setBilling || !h.setUsage) return ctx.skip();
      const ann = await join('Ann');
      await h.setUsage!(team.id, 48);
      const first1 = await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'one' });
      await ann.respondRequest(team.id, first1.id, { status: 'answered', answer: 'a' });
      await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'two', parentId: first1.id });
      expect((await ann.getPlan(team.id)).questions).toBe(50);
      expect(await code(boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'three' }))).toBe('limit');
      await h.setBilling!(team.id, { plan: 'starter', status: 'past_due', seats: 5, interval: 'month', currentPeriodEnd: 0, cancelAtPeriodEnd: false, provider: 'paddle', ownerUid: boss.uid });
      await boss.createRequest(team.id, { targetUid: ann.uid, targetName: 'Ann', question: 'three' });
      expect((await boss.getPlan(team.id)).questions).toBe(51);
      await h.done?.();
    });

    it('shows the plan only to members', async () => {
      const { h, team } = await free();
      const outsider = await h.user();
      expect(await code(outsider.getPlan(team.id))).toBe('permission-denied');
      await h.done?.();
    });

    it('lets a person own one open team, more on Pro, and frees a place when they close one', async (ctx) => {
      const { h, boss, team } = await free();
      if (!h.setAccount) return ctx.skip();
      expect(await code(boss.createTeam('Second', 'Boss'))).toBe('limit');
      // Joining other people's teams is not limited.
      const other = await h.user();
      const theirs = await other.createTeam('Theirs', 'Other');
      await boss.joinTeam((await other.createInvite(theirs.id)).code, 'Boss');
      expect((await boss.listMyTeams()).length).toBe(2);
      // Closing the team you own makes room for a new one.
      await boss.closeTeam(team.id);
      const next = await boss.createTeam('Next', 'Boss');
      expect(await code(boss.createTeam('Third', 'Boss'))).toBe('limit');
      // Pro lets you own up to 5.
      await h.setAccount!(boss.uid, PRO);
      for (const n of ['B', 'C', 'D', 'E']) await boss.createTeam(n, 'Boss');
      expect(await code(boss.createTeam('F', 'Boss'))).toBe('limit');
      // When the plan ends, the teams stay, but no new one can be started.
      await h.setAccount!(boss.uid, { ...PRO, status: 'canceled' });
      expect(await code(boss.createTeam('G', 'Boss'))).toBe('limit');
      expect((await boss.listMyTeams()).some((t) => t.team.id === next.id)).toBe(true);
      await h.done?.();
    });

    it("shows each person their own plan and nobody else's", async (ctx) => {
      const { h, boss, team, join } = await free();
      if (!h.setAccount) return ctx.skip();
      const ann = await join('Ann');
      const mine: Account = {
        plan: 'pro', status: 'trialing', teamsLimit: 5, membersPerTeam: 10, teams: [team.id], currentPeriodEnd: 2_000_000_000_000,
        cancelAtPeriodEnd: false, trialEnd: 2_000_000_000_000, provider: 'paddle',
      };
      await h.setAccount!(boss.uid, mine);
      expect((await boss.getPlan(team.id)).account).toEqual(mine);
      expect((await ann.getPlan(team.id)).account).toBeNull();
      await h.done?.();
    });
  });
}
