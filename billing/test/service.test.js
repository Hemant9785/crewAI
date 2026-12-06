// @ts-check
import { describe, expect, it } from 'vitest';
import { loadConfig, planForPrice, priceFor } from '../src/config.js';
import { handle } from '../src/handler.js';
import { signForTest, verifySignature } from '../src/paddle.js';
import { createService, decide } from '../src/service.js';

const SECRET = 'pdl_ntfset_test_secret';
const NOW = Date.parse('2026-12-01T10:00:00Z');
const BOSS = 'x'.repeat(30);
const ANN = 'a'.repeat(30);
const cfg = loadConfig({
  PADDLE_ENV: 'sandbox', PADDLE_API_KEY: 'k', PADDLE_WEBHOOK_SECRET: SECRET,
  PADDLE_PRICE_STARTER: 'pri_s_trial', PADDLE_PRICE_STARTER_NOTRIAL: 'pri_s', PADDLE_PRICE_PRO: 'pri_p_trial', PADDLE_PRICE_PRO_NOTRIAL: 'pri_p',
});

function world() {
  /** @type {Map<string, any>} */
  const billing = new Map();
  /** @type {Map<string, any>} */
  const accounts = new Map();
  /** @type {Set<string>} */
  const events = new Set();
  const teams = new Map([
    ['team1', { open: true, memberCount: 2 }], ['team2', { open: true, memberCount: 4 }], ['team3', { open: true, memberCount: 1 }],
    ['big', { open: true, memberCount: 11 }], ['closed1', { open: false, memberCount: 1 }],
  ]);
  const members = new Map([
    ['team1/boss', 'manager'], ['team1/ann', 'member'], ['team2/boss', 'manager'], ['team3/boss', 'manager'], ['team3/ann', 'manager'],
    ['big/boss', 'manager'], ['closed1/boss', 'manager'],
  ]);
  /** @type {any[]} */
  const calls = [];
  let throttled = false;
  /** @type {import('../src/service.js').Store} */
  const store = {
    team: async (id) => {
      const t = teams.get(id);
      return t ? { ...t, name: `Team ${id}` } : null;
    },
    myTeams: async (uid) => [...members.keys()].filter((k) => k.endsWith(`/${uid}`)).map((k) => k.split('/')[0] ?? ''),
    usage: async (teamId, month) => (teamId === 'team1' && month === '2026-12' ? 7 : 0),
    ownedCount: async (uid) => (uid === 'boss' ? 4 : 0),
    member: async (t, u) => (members.has(`${t}/${u}`) ? { role: members.get(`${t}/${u}`) ?? '' } : null),
    billing: async (id) => billing.get(id) ?? null,
    account: async (uid) => accounts.get(uid) ?? null,
    throttle: async () => !throttled,
    transact: async ({ uid, teams: extra, eventId }, fn) => {
      if (eventId && events.has(eventId)) return 'duplicate';
      if (eventId) events.add(eventId);
      const account = structuredClone(accounts.get(uid) ?? null);
      /** @type {Record<string, any>} */
      const billings = {};
      for (const t of new Set([...(account?.teams ?? []), ...extra])) billings[t] = billing.get(t) ?? null;
      const change = fn({ account, billings });
      if (!change) return 'ignored';
      if (change.account) accounts.set(uid, change.account);
      for (const [t, b] of Object.entries(change.billings)) b ? billing.set(t, b) : billing.delete(t);
      return 'applied';
    },
  };
  /** @type {import('../src/paddle.js').Paddle} */
  const paddle = {
    createCheckout: async (i) => (calls.push(['checkout', i]), { url: 'https://aimeet.example/pay?_ptxn=txn_1', transactionId: 'txn_1' }),
    portalLink: async (c, s) => (calls.push(['portal', c, s]), 'https://customer-portal.paddle.com/x'),
    changePlan: async (s, p, m) => void calls.push(['change', s, p, m]),
  };
  const svc = createService({
    cfg, store, paddle, now: () => NOW,
    verifyToken: async (t) => {
      if (t === BOSS) return 'boss';
      if (t === ANN) return 'ann';
      throw new Error('bad');
    },
  });
  return { svc, billing, accounts, calls, setThrottled: (v = true) => (throttled = v) };
}

/** @param {unknown} body */
const req = (body, token = BOSS) =>
  new Request('https://billing.test/api', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

const status = async (/** @type {Promise<unknown>} */ p) => p.then(() => 200, (/** @type {any} */ e) => e.status ?? 500);

/** @param {string} id @param {string} type @param {any} data */
function event(id, type, data, occurred = '2026-12-01T09:59:00Z') {
  const raw = JSON.stringify({ event_id: id, event_type: type, occurred_at: occurred, data });
  return new Request('https://billing.test/hook', { method: 'POST', headers: { 'paddle-signature': signForTest(raw, SECRET, NOW) }, body: raw });
}
const sub = (over = {}) => ({
  id: 'sub_1', status: 'trialing', customer_id: 'ctm_1', custom_data: { uid: 'boss', teamId: 'team1', plan: 'pro' },
  items: [{ price: { id: 'pri_p_trial' }, quantity: 1 }],
  current_billing_period: { starts_at: '2026-12-01T00:00:00Z', ends_at: '2026-12-31T00:00:00Z' }, scheduled_change: null,
  ...over,
});
/** Boss pays for Pro (in the free month), covering team1. */
async function proWorld() {
  const w = world();
  await w.svc.webhook(event('evt_0', 'subscription.created', sub()));
  return w;
}

describe('config', () => {
  it('sells the free first month once, then the price without it', () => {
    expect(priceFor(cfg, 'starter', false)).toBe('pri_s_trial');
    expect(priceFor(cfg, 'starter', true)).toBe('pri_s');
    expect(priceFor(loadConfig({ PADDLE_PRICE_PRO: 'pri_p_trial' }), 'pro', true)).toBe('');
  });

  it('sells the first price in a list and still recognises the older ones', () => {
    const c = loadConfig({ PADDLE_PRICE_STARTER: ' pri_s2_trial , pri_s_trial', PADDLE_PRICE_STARTER_NOTRIAL: 'pri_s2,pri_s,', PADDLE_PRICE_PRO: 'pri_p2_trial' });
    expect(priceFor(c, 'starter', false)).toBe('pri_s2_trial');
    expect(priceFor(c, 'starter', true)).toBe('pri_s2');
    for (const id of ['pri_s2_trial', 'pri_s_trial', 'pri_s2', 'pri_s']) expect(planForPrice(c, id)).toBe('starter');
    expect(planForPrice(c, 'pri_p2_trial')).toBe('pro');
    for (const id of ['', 'pri_other', 'constructor', '__proto__', 'toString']) expect(planForPrice(c, id)).toBeNull();
  });
});

describe('checkout', () => {
  it('gives a manager a link for one plan, bound to them and the team on the server', async () => {
    const w = world();
    const res = await w.svc.checkout(req({ teamId: 'team1', plan: 'pro' }));
    expect(res.url).toBe('https://aimeet.example/pay?_ptxn=txn_1');
    expect(res.transactionId).toBe('txn_1');
    expect(res.message).toContain('first month is free');
    expect(w.calls[0]).toEqual(['checkout', { priceId: 'pri_p_trial', quantity: 1, customData: { uid: 'boss', teamId: 'team1', plan: 'pro' } }]);
  });

  it('gives no second free month to someone who had one', async () => {
    const w = await proWorld();
    await w.svc.webhook(event('evt_1', 'subscription.canceled', sub({ status: 'canceled' }), '2026-12-01T09:59:30Z'));
    const res = await w.svc.checkout(req({ teamId: 'team1', plan: 'starter' }));
    expect(w.calls.at(-1)[1].priceId).toBe('pri_s');
    expect(res.message).not.toContain('free');
  });

  it('refuses signed-out, non-managers, closed teams, outsiders, big teams, bad input and repeat calls', async () => {
    const w = world();
    const good = { teamId: 'team1', plan: 'starter' };
    expect(await status(w.svc.checkout(new Request('https://b/', { method: 'POST', body: '{}' })))).toBe(401);
    expect(await status(w.svc.checkout(req(good, 'z'.repeat(30))))).toBe(401);
    expect(await status(w.svc.checkout(req(good, ANN)))).toBe(403);
    expect(await status(w.svc.checkout(req({ ...good, teamId: 'closed1' })))).toBe(403);
    expect(await status(w.svc.checkout(req({ ...good, teamId: 'other' })))).toBe(403);
    expect(await status(w.svc.checkout(req({ ...good, teamId: 'big' })))).toBe(409); // 11 members, plans cover 10
    expect(await status(w.svc.checkout(req({ ...good, teamId: '../x' })))).toBe(400);
    expect(await status(w.svc.checkout(req({ ...good, plan: 'enterprise' })))).toBe(400);
    expect(await status(w.svc.checkout(req({ ...good, plan: 'team' })))).toBe(400);
    expect(await status(w.svc.checkout(new Request('https://b/', { method: 'POST', headers: { authorization: `Bearer ${BOSS}` }, body: '[1]' })))).toBe(400);
    w.setThrottled();
    expect(await status(w.svc.checkout(req(good)))).toBe(429);
    expect(w.calls).toEqual([]);
  });

  it('refuses a second plan for the same person, and a team someone else already pays for', async () => {
    const w = await proWorld();
    expect(await status(w.svc.checkout(req({ teamId: 'team2', plan: 'starter' })))).toBe(409);
    expect(await status(w.svc.checkout(req({ teamId: 'team1', plan: 'starter' }, ANN)))).toBe(403); // ann is no manager of team1
    expect(await status(w.svc.checkout(req({ teamId: 'team3', plan: 'starter' }, ANN)))).toBe(200);
    await w.svc.add(req({ teamId: 'team3' }));
    expect(await status(w.svc.checkout(req({ teamId: 'team3', plan: 'starter' }, ANN)))).toBe(409);
  });

  it('sells a plan from the website without a team; the person adds teams later', async () => {
    const w = world();
    const res = await w.svc.checkout(req({ plan: 'starter' }, ANN));
    expect(res.transactionId).toBe('txn_1');
    expect(w.calls[0]).toEqual(['checkout', { priceId: 'pri_s_trial', quantity: 1, customData: { uid: 'ann', teamId: '', plan: 'starter' } }]);
    expect(await status(w.svc.checkout(req({ plan: 'starter', teamId: 7 }, ANN)))).toBe(400);
  });
});

describe('account page', () => {
  it('shows the caller their own plan and only the open teams they are in', async () => {
    const w = await proWorld();
    const boss = await w.svc.account(req({}));
    expect(boss.plan).toMatchObject({ plan: 'pro', name: 'Pro', status: 'trialing', paid: true, teamsUsed: 1, teamsLimit: 5, manageable: true });
    expect(boss.teams.map((t) => t.id).sort()).toEqual(['big', 'team1', 'team2', 'team3']); // closed1 is left out
    expect(boss.teams.find((t) => t.id === 'team1')).toMatchObject({ name: 'Team team1', role: 'manager', plan: 'pro', onMyPlan: true, questions: 7, questionLimit: 0 });
    expect(boss.teams.find((t) => t.id === 'team2')).toMatchObject({ plan: 'free', seats: 3, questions: 0, questionLimit: 50 });
    expect(boss).toMatchObject({ owned: { teams: 4, limit: 5 }, month: '2026-12' });
    const ann = await w.svc.account(req({}, ANN));
    expect(ann.plan).toBeNull();
    expect(ann.owned).toEqual({ teams: 0, limit: 1 });
    expect(ann.teams.find((t) => t.id === 'team1')).toMatchObject({ role: 'member', onMyPlan: false });
    expect(JSON.stringify(ann)).not.toContain('ctm_1');
    expect(await status(w.svc.account(req({}, 'z'.repeat(30))))).toBe(401);
  });
});

describe('webhook', () => {
  it('verifies the signature and writes the account and the paying team once, ignoring repeats', async () => {
    const w = world();
    expect(await w.svc.webhook(event('evt_1', 'subscription.created', sub()))).toEqual({ result: 'applied', type: 'subscription.created' });
    expect(w.accounts.get('boss')).toMatchObject({
      plan: 'pro', status: 'trialing', teamsLimit: 5, membersPerTeam: 10, teams: ['team1'], provider: 'paddle',
      customerId: 'ctm_1', subscriptionId: 'sub_1', trialEnd: Date.parse('2026-12-31T00:00:00Z'), hadTrial: true,
    });
    expect(w.billing.get('team1')).toMatchObject({ plan: 'pro', status: 'trialing', seats: 10, ownerUid: 'boss', interval: 'month' });
    expect((await w.svc.webhook(event('evt_1', 'subscription.created', sub()))).result).toBe('duplicate');
  });

  it('refuses bad, missing, old and tampered signatures', async () => {
    const w = world();
    const raw = JSON.stringify({ event_id: 'evt_x', event_type: 'subscription.created', data: sub() });
    const send = (/** @type {string} */ sig) => w.svc.webhook(new Request('https://b/', { method: 'POST', headers: sig ? { 'paddle-signature': sig } : {}, body: raw }));
    expect(await status(send(''))).toBe(401);
    expect(await status(send(signForTest(raw, 'other-secret', NOW)))).toBe(401);
    expect(await status(send(signForTest(raw, SECRET, NOW - 10 * 60_000)))).toBe(401);
    expect(await status(send(signForTest(raw + ' ', SECRET, NOW)))).toBe(401);
    expect(verifySignature('ts=abc;h1=zz', raw, SECRET, NOW)).toBe(false);
    expect(w.accounts.size).toBe(0);
  });

  it('keeps the newest state when events arrive out of order, and updates every covered team', async () => {
    const w = await proWorld();
    await w.svc.add(req({ teamId: 'team2' }));
    await w.svc.webhook(event('evt_2', 'subscription.updated', sub({ status: 'active' }), '2026-12-01T09:59:30Z'));
    expect((await w.svc.webhook(event('evt_1', 'subscription.updated', sub({ status: 'past_due' }), '2026-12-01T09:59:10Z'))).result).toBe('ignored');
    expect(w.billing.get('team2').status).toBe('active');
    await w.svc.webhook(event('evt_3', 'subscription.updated', sub({ status: 'active', scheduled_change: { action: 'cancel' } }), '2026-12-01T09:59:40Z'));
    expect(w.billing.get('team1').cancelAtPeriodEnd).toBe(true);
    await w.svc.webhook(event('evt_4', 'subscription.canceled', sub({ status: 'canceled' }), '2026-12-01T09:59:50Z'));
    expect(w.billing.get('team1').status).toBe('canceled');
    expect(w.billing.get('team2').status).toBe('canceled');
  });

  it('moving to Starter keeps only the first team paid', async () => {
    const w = await proWorld();
    await w.svc.add(req({ teamId: 'team2' }));
    await w.svc.webhook(event('evt_5', 'subscription.updated', sub({ status: 'active', items: [{ price: { id: 'pri_s' }, quantity: 1 }] }), '2026-12-01T09:59:30Z'));
    expect(w.accounts.get('boss')).toMatchObject({ plan: 'starter', teamsLimit: 1, teams: ['team1', 'team2'] });
    expect(w.billing.get('team1').plan).toBe('starter');
    expect(w.billing.has('team2')).toBe(false);
  });

  it('ignores events for unknown people, unknown prices, other event types and bad ids; an unknown team adds none', async () => {
    const w = world();
    expect((await w.svc.webhook(event('e1', 'subscription.created', sub({ custom_data: { uid: '../x' } })))).result).toBe('ignored');
    expect((await w.svc.webhook(event('e2', 'subscription.created', sub({ items: [{ price: { id: 'pri_other' }, quantity: 1 }] })))).result).toBe('ignored');
    expect((await w.svc.webhook(event('e3', 'transaction.completed', { id: 'txn_1' }))).result).toBe('ignored');
    expect((await w.svc.webhook(event('e4', 'subscription.created', sub({ custom_data: null })))).result).toBe('ignored');
    expect(w.accounts.size).toBe(0);
    expect((await w.svc.webhook(event('e5', 'subscription.created', sub({ custom_data: { uid: 'boss', teamId: 'nobody' } })))).result).toBe('applied');
    expect(w.accounts.get('boss').teams).not.toContain('nobody');
    expect(w.billing.has('nobody')).toBe(false);
  });

  it('covers the teams the buyer manages when checkout named none, up to the plan and only teams that fit', async () => {
    const w = world();
    // Pro (5 teams of 10): team1, team2 and team3; not "big" (11 members), not the closed team, not one Boss only joined.
    await w.svc.webhook(event('evt_1', 'subscription.created', sub({ custom_data: { uid: 'boss', teamId: '', plan: 'pro' } })));
    expect(w.accounts.get('boss').teams).toEqual(['team1', 'team2', 'team3']);
    for (const t of ['team1', 'team2', 'team3']) expect(w.billing.get(t)).toMatchObject({ plan: 'pro', ownerUid: 'boss', seats: 10 });
    expect(w.billing.has('big')).toBe(false);
    expect(w.billing.has('closed1')).toBe(false);
    // The second event for the same subscription keeps the same teams.
    await w.svc.webhook(event('evt_2', 'subscription.updated', sub({ status: 'active', custom_data: { uid: 'boss', teamId: '' } }), '2026-12-01T09:59:30Z'));
    expect(w.accounts.get('boss').teams).toEqual(['team1', 'team2', 'team3']);
  });

  it('a Starter plan bought without a team covers one; a member-only team or a team on another plan is never taken', async () => {
    const w = world();
    w.billing.set('team3', { plan: 'pro', status: 'active', seats: 10, ownerUid: 'someone', provider: 'paddle' });
    await w.svc.webhook(event('evt_1', 'subscription.created', sub({ custom_data: { uid: 'ann', teamId: '' }, items: [{ price: { id: 'pri_s_trial' }, quantity: 1 }] })));
    // Ann manages only team3, which someone else pays for; she is a member (not manager) of team1.
    expect(w.accounts.get('ann').teams).toEqual([]);
    expect(w.billing.get('team3').ownerUid).toBe('someone');
    const v = world();
    await v.svc.webhook(event('evt_1', 'subscription.created', sub({ custom_data: { uid: 'boss' }, items: [{ price: { id: 'pri_s_trial' }, quantity: 1 }] })));
    expect(v.accounts.get('boss').teams).toEqual(['team1']);
    expect(v.billing.get('team1').plan).toBe('starter');
    expect(v.billing.has('team2')).toBe(false);
  });

  it('never puts back teams the person took off, and adds none for a subscription that is not paid', async () => {
    const w = world();
    await w.svc.webhook(event('evt_1', 'subscription.created', sub({ custom_data: { uid: 'boss', teamId: '' } })));
    for (const t of ['team1', 'team2', 'team3']) await w.svc.remove(req({ teamId: t }));
    expect(w.accounts.get('boss').teams).toEqual([]);
    await w.svc.webhook(event('evt_2', 'subscription.updated', sub({ status: 'active', custom_data: { uid: 'boss', teamId: '' } }), '2026-12-01T09:59:30Z'));
    expect(w.accounts.get('boss').teams).toEqual([]);
    expect(w.billing.size).toBe(0);
    const v = world();
    await v.svc.webhook(event('evt_1', 'subscription.created', sub({ status: 'paused', custom_data: { uid: 'boss', teamId: '' } })));
    expect(v.accounts.get('boss').teams).toEqual([]);
    expect(v.billing.size).toBe(0);
  });

  it('never lets an old subscription ending, or checkout, replace a paid invoice plan or another live subscription', () => {
    const base = { plan: 'pro', status: 'active', teamsLimit: 5, membersPerTeam: 10, teams: ['t'], provider: 'paddle', customerId: '', subscriptionId: 'sub_1', currentPeriodEnd: 0, cancelAtPeriodEnd: false, trialEnd: 0, hadTrial: true, eventAt: 5 };
    const invoice = { ...base, plan: 'enterprise', provider: 'invoice', subscriptionId: 'invoice-x' };
    expect(decide(/** @type {any} */ (invoice), /** @type {any} */ (base), '')).toBeNull();
    expect(decide(/** @type {any} */ (base), /** @type {any} */ ({ ...base, subscriptionId: 'sub_0', status: 'canceled' }), '')).toBeNull();
    expect(decide(/** @type {any} */ ({ ...base, status: 'canceled' }), /** @type {any} */ ({ ...base, subscriptionId: 'sub_2', teams: [] }), 'u')).toMatchObject({ subscriptionId: 'sub_2', teams: ['t'] });
  });

  it('does not take over a team on an invoice plan', async () => {
    const w = world();
    w.billing.set('team1', { plan: 'enterprise', status: 'active', seats: 50, provider: 'invoice', ownerUid: '' });
    await w.svc.webhook(event('evt_1', 'subscription.created', sub()));
    expect(w.billing.get('team1').plan).toBe('enterprise');
  });
});

describe('add, remove and change', () => {
  it('adds teams up to the plan limit and refuses others', async () => {
    const w = await proWorld();
    expect((await w.svc.add(req({ teamId: 'team2' }))).message).toContain('Pro');
    expect((await w.svc.add(req({ teamId: 'team2' }))).message).toContain('already');
    expect(w.accounts.get('boss').teams).toEqual(['team1', 'team2']);
    expect(w.billing.get('team2')).toMatchObject({ plan: 'pro', seats: 10, ownerUid: 'boss' });
    expect(await status(w.svc.add(req({ teamId: 'big' })))).toBe(409);
    expect(await status(w.svc.add(req({ teamId: 'closed1' })))).toBe(403);
    expect(await status(w.svc.add(req({ teamId: 'team1' }, ANN)))).toBe(403);
    expect(await status(w.svc.add(req({ teamId: 'team3' }, ANN)))).toBe(404); // ann has no plan
  });

  it('Starter covers one team', async () => {
    const w = world();
    await w.svc.webhook(event('evt_1', 'subscription.created', sub({ items: [{ price: { id: 'pri_s_trial' }, quantity: 1 }] })));
    expect(await status(w.svc.add(req({ teamId: 'team2' })))).toBe(409);
  });

  it('removes a team back to Free, only for the plan owner', async () => {
    const w = await proWorld();
    await w.svc.add(req({ teamId: 'team2' }));
    expect(await status(w.svc.remove(req({ teamId: 'team2' }, ANN)))).toBe(404);
    expect((await w.svc.remove(req({ teamId: 'team2' }))).message).toContain('Free');
    expect(w.billing.has('team2')).toBe(false);
    expect(w.accounts.get('boss').teams).toEqual(['team1']);
    expect(await status(w.svc.remove(req({ teamId: 'team2' })))).toBe(404);
  });

  it('changes plan through Paddle without billing in the free month, refusing too many teams', async () => {
    const w = await proWorld();
    expect((await w.svc.change(req({ plan: 'pro' }))).message).toContain('already');
    await w.svc.add(req({ teamId: 'team2' }));
    expect(await status(w.svc.change(req({ plan: 'starter' })))).toBe(409);
    await w.svc.remove(req({ teamId: 'team2' }));
    expect((await w.svc.change(req({ plan: 'starter' }))).message).toContain('free month');
    expect(w.calls.at(-1)).toEqual(['change', 'sub_1', 'pri_s', 'do_not_bill']);
    expect(await status(w.svc.change(req({ plan: 'gold' })))).toBe(400);
    expect(await status(w.svc.change(req({ plan: 'pro' }, ANN)))).toBe(404);
  });

  it('gives the portal link only to someone with a plan', async () => {
    const w = await proWorld();
    expect(await w.svc.portal(req({}))).toEqual({ url: 'https://customer-portal.paddle.com/x' });
    expect(await status(w.svc.portal(req({}, ANN)))).toBe(404);
  });
});

describe('http wrapper', () => {
  it('turns errors into JSON without details, and provider failures into 502', async () => {
    const w = world();
    const res = await handle('checkout', () => w.svc)(req({ teamId: 'team1', plan: 'pro' }, ANN));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'not-manager', message: 'Only a manager can put a team on a plan.' });
    const boom = await handle('portal', () => /** @type {any} */ ({ portal: async () => { throw new TypeError('secret detail'); } }))(req({}));
    expect(boom.status).toBe(500);
    expect(JSON.stringify(await boom.json())).not.toContain('secret');
  });
});
