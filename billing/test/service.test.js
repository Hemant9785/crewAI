// @ts-check
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { handle } from '../src/handler.js';
import { signForTest, verifySignature } from '../src/paddle.js';
import { createService, decide } from '../src/service.js';

const SECRET = 'pdl_ntfset_test_secret';
const NOW = Date.parse('2026-12-01T10:00:00Z');
const TOKEN = 'x'.repeat(30);
const cfg = loadConfig({
  PADDLE_ENV: 'sandbox', PADDLE_API_KEY: 'k', PADDLE_WEBHOOK_SECRET: SECRET,
  PADDLE_PRICE_TEAM_MONTH: 'pri_team_m', PADDLE_PRICE_TEAM_YEAR: 'pri_team_y', PADDLE_PRICE_BUSINESS_MONTH: 'pri_biz_m',
});

function world() {
  /** @type {Map<string, any>} */
  const billing = new Map();
  /** @type {Set<string>} */
  const events = new Set();
  const teams = new Map([['team1', { open: true, memberCount: 2 }], ['closed1', { open: false, memberCount: 1 }]]);
  const members = new Map([['team1/boss', 'manager'], ['team1/ann', 'member'], ['closed1/boss', 'manager']]);
  /** @type {any[]} */
  const calls = [];
  let throttled = false;
  /** @type {import('../src/service.js').Store} */
  const store = {
    team: async (id) => teams.get(id) ?? null,
    member: async (t, u) => (members.has(`${t}/${u}`) ? { role: members.get(`${t}/${u}`) ?? '' } : null),
    billing: async (id) => billing.get(id) ?? null,
    throttle: async () => !throttled,
    applyEvent: async (eventId, _type, teamId, fn) => {
      if (events.has(eventId)) return 'duplicate';
      events.add(eventId);
      const next = fn(billing.get(teamId) ?? null);
      if (!next) return 'ignored';
      billing.set(teamId, next);
      return 'applied';
    },
  };
  /** @type {import('../src/paddle.js').Paddle} */
  const paddle = {
    createCheckout: async (i) => (calls.push(['checkout', i]), 'https://repobridge.example/pay?_ptxn=txn_1'),
    portalLink: async (c, s) => (calls.push(['portal', c, s]), 'https://customer-portal.paddle.com/x'),
    changeQuantity: async (s, p, q) => void calls.push(['seats', s, p, q]),
  };
  const svc = createService({
    cfg, store, paddle, now: () => NOW,
    verifyToken: async (t) => {
      if (t === TOKEN) return 'boss';
      if (t === 'a'.repeat(30)) return 'ann';
      throw new Error('bad');
    },
  });
  return { svc, billing, calls, teams, setThrottled: (v = true) => (throttled = v) };
}

/** @param {unknown} body */
const req = (body, token = TOKEN) =>
  new Request('https://billing.test/api', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

const status = async (/** @type {Promise<unknown>} */ p) => p.then(() => 200, (/** @type {any} */ e) => e.status ?? 500);

/** @param {string} id @param {string} type @param {any} data */
function event(id, type, data, occurred = '2026-12-01T09:59:00Z') {
  const raw = JSON.stringify({ event_id: id, event_type: type, occurred_at: occurred, data });
  return new Request('https://billing.test/hook', { method: 'POST', headers: { 'paddle-signature': signForTest(raw, SECRET, NOW) }, body: raw });
}
const sub = (over = {}) => ({
  id: 'sub_1', status: 'active', customer_id: 'ctm_1', custom_data: { teamId: 'team1', uid: 'boss' },
  items: [{ price: { id: 'pri_team_m' }, quantity: 5 }],
  current_billing_period: { starts_at: '2026-12-01T00:00:00Z', ends_at: '2027-01-01T00:00:00Z' }, scheduled_change: null,
  ...over,
});

describe('checkout', () => {
  it('gives a manager a checkout link bound to the team on the server', async () => {
    const w = world();
    expect(await w.svc.checkout(req({ teamId: 'team1', plan: 'team', seats: 5, interval: 'month' }))).toEqual({ url: 'https://repobridge.example/pay?_ptxn=txn_1' });
    expect(w.calls[0]).toEqual(['checkout', { priceId: 'pri_team_m', quantity: 5, customData: { teamId: 'team1', uid: 'boss' } }]);
  });

  it('refuses signed-out, non-managers, closed teams, outsiders, bad input and repeat calls', async () => {
    const w = world();
    const good = { teamId: 'team1', plan: 'team', seats: 5, interval: 'month' };
    expect(await status(w.svc.checkout(new Request('https://b/', { method: 'POST', body: '{}' })))).toBe(401);
    expect(await status(w.svc.checkout(req(good, 'z'.repeat(30))))).toBe(401);
    expect(await status(w.svc.checkout(req(good, 'a'.repeat(30))))).toBe(403);
    expect(await status(w.svc.checkout(req({ ...good, teamId: 'closed1' })))).toBe(403);
    expect(await status(w.svc.checkout(req({ ...good, teamId: 'other' })))).toBe(403);
    expect(await status(w.svc.checkout(req({ ...good, teamId: '../x' })))).toBe(400);
    expect(await status(w.svc.checkout(req({ ...good, plan: 'enterprise' })))).toBe(400);
    expect(await status(w.svc.checkout(req({ ...good, interval: 'week' })))).toBe(400);
    expect(await status(w.svc.checkout(req({ ...good, seats: 1 })))).toBe(400); // fewer than the 2 members
    expect(await status(w.svc.checkout(req({ ...good, seats: 2.5 })))).toBe(400);
    expect(await status(w.svc.checkout(req({ ...good, plan: 'business', interval: 'year' })))).toBe(503); // no price set
    expect(await status(w.svc.checkout(new Request('https://b/', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '[1]' })))).toBe(400);
    w.setThrottled();
    expect(await status(w.svc.checkout(req(good)))).toBe(429);
    expect(w.calls).toEqual([]);
  });

  it('refuses a second subscription for a team that already pays', async () => {
    const w = world();
    await w.svc.webhook(event('evt_1', 'subscription.created', sub()));
    expect(await status(w.svc.checkout(req({ teamId: 'team1', plan: 'team', seats: 5, interval: 'month' })))).toBe(409);
  });
});

describe('webhook', () => {
  it('verifies the signature and writes the plan once, ignoring repeats', async () => {
    const w = world();
    expect(await w.svc.webhook(event('evt_1', 'subscription.created', sub()))).toEqual({ result: 'applied', type: 'subscription.created' });
    expect(w.billing.get('team1')).toMatchObject({
      plan: 'team', status: 'active', seats: 5, interval: 'month', currentPeriodEnd: Date.parse('2027-01-01T00:00:00Z'),
      cancelAtPeriodEnd: false, provider: 'paddle', customerId: 'ctm_1', subscriptionId: 'sub_1',
    });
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
    expect(w.billing.size).toBe(0);
  });

  it('keeps the newest state when events arrive out of order, and records cancellation', async () => {
    const w = world();
    await w.svc.webhook(event('evt_2', 'subscription.updated', sub({ items: [{ price: { id: 'pri_team_m' }, quantity: 8 }] }), '2026-12-01T09:59:30Z'));
    expect((await w.svc.webhook(event('evt_1', 'subscription.created', sub(), '2026-12-01T09:59:00Z'))).result).toBe('ignored');
    expect(w.billing.get('team1').seats).toBe(8);
    await w.svc.webhook(event('evt_3', 'subscription.updated', sub({ scheduled_change: { action: 'cancel', effective_at: '2027-01-01T00:00:00Z' } }), '2026-12-01T09:59:40Z'));
    expect(w.billing.get('team1').cancelAtPeriodEnd).toBe(true);
    await w.svc.webhook(event('evt_4', 'subscription.canceled', sub({ status: 'canceled' }), '2026-12-01T09:59:50Z'));
    expect(w.billing.get('team1').status).toBe('canceled');
  });

  it('ignores events for unknown teams, unknown prices, other event types and missing team ids', async () => {
    const w = world();
    expect((await w.svc.webhook(event('e1', 'subscription.created', sub({ custom_data: { teamId: 'nobody' } })))).result).toBe('ignored');
    expect((await w.svc.webhook(event('e2', 'subscription.created', sub({ items: [{ price: { id: 'pri_other' }, quantity: 1 }] })))).result).toBe('ignored');
    expect((await w.svc.webhook(event('e3', 'transaction.completed', { id: 'txn_1' }))).result).toBe('ignored');
    expect((await w.svc.webhook(event('e4', 'subscription.created', sub({ custom_data: null })))).result).toBe('ignored');
    expect(w.billing.size).toBe(0);
  });

  it('never lets an old subscription ending, or checkout, replace a paid invoice plan or another live subscription', async () => {
    const invoice = { plan: 'enterprise', status: 'active', seats: 50, interval: 'year', currentPeriodEnd: 0, cancelAtPeriodEnd: true, provider: 'invoice', customerId: '', subscriptionId: 'invoice-team1', eventAt: 0 };
    const next = { ...invoice, plan: 'team', provider: 'paddle', subscriptionId: 'sub_9', eventAt: 5 };
    expect(decide(/** @type {any} */ (invoice), /** @type {any} */ (next))).toBeNull();
    const live = { ...next, subscriptionId: 'sub_1' };
    expect(decide(/** @type {any} */ (live), /** @type {any} */ ({ ...next, subscriptionId: 'sub_0', status: 'canceled' }))).toBeNull();
    expect(decide(/** @type {any} */ ({ ...live, status: 'canceled' }), /** @type {any} */ (next))).toEqual(next);
  });
});

describe('portal and seats', () => {
  it('needs a subscription, then returns the portal link and changes seats (not below the member count)', async () => {
    const w = world();
    expect(await status(w.svc.portal(req({ teamId: 'team1' })))).toBe(404);
    expect(await status(w.svc.seats(req({ teamId: 'team1', seats: 6 })))).toBe(404);
    await w.svc.webhook(event('evt_1', 'subscription.created', sub()));
    expect(await w.svc.portal(req({ teamId: 'team1' }))).toEqual({ url: 'https://customer-portal.paddle.com/x' });
    expect(await status(w.svc.portal(req({ teamId: 'team1' }, 'a'.repeat(30))))).toBe(403);
    expect((await w.svc.seats(req({ teamId: 'team1', seats: 6 }))).message).toContain('6');
    expect(w.calls.at(-1)).toEqual(['seats', 'sub_1', 'pri_team_m', 6]);
    expect(await status(w.svc.seats(req({ teamId: 'team1', seats: 1 })))).toBe(400);
  });
});

describe('http wrapper', () => {
  it('turns errors into JSON without details, and provider failures into 502', async () => {
    const w = world();
    const res = await handle('checkout', () => w.svc)(req({ teamId: 'team1' }, 'a'.repeat(30)));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'not-manager', message: 'Only a manager can change the plan.' });
    const boom = await handle('portal', () => /** @type {any} */ ({ portal: async () => { throw new TypeError('secret detail'); } }))(req({}));
    expect(boom.status).toBe(500);
    expect(JSON.stringify(await boom.json())).not.toContain('secret');
  });
});
