// @ts-check
// What the billing endpoints do, without HTTP plumbing or Firebase details, so it can be tested with fakes.
import { MAX_SEATS, PLANS, INTERVALS, planForPrice, priceFor } from './config.js';
import { verifySignature } from './paddle.js';

export class HttpError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * The record the app reads at `billing/{teamId}`. Written only by this service (and scripts/set-plan.mjs).
 * @typedef {object} Billing
 * @property {'free' | 'team' | 'business' | 'enterprise'} plan
 * @property {'active' | 'trialing' | 'past_due' | 'paused' | 'canceled'} status
 * @property {number} seats
 * @property {'month' | 'year' | ''} interval
 * @property {number} currentPeriodEnd  milliseconds, 0 when unknown
 * @property {boolean} cancelAtPeriodEnd
 * @property {'paddle' | 'razorpay' | 'invoice'} provider
 * @property {string} customerId
 * @property {string} subscriptionId
 * @property {number} eventAt  when the provider event happened, to ignore events that arrive out of order
 */

/**
 * @typedef {object} Store
 * @property {(teamId: string) => Promise<{ open: boolean, memberCount: number } | null>} team
 * @property {(teamId: string, uid: string) => Promise<{ role: string } | null>} member
 * @property {(teamId: string) => Promise<Billing | null>} billing
 * @property {(uid: string, ms: number) => Promise<boolean>} throttle  false when this person called within `ms`
 * @property {(eventId: string, type: string, teamId: string, decide: (existing: Billing | null) => Billing | null) => Promise<'applied' | 'ignored' | 'duplicate'>} applyEvent
 *   In one transaction: skip a repeated event id, otherwise record it and write what `decide` returns (null writes nothing).
 */

/**
 * @typedef {object} Deps
 * @property {import('./config.js').Config} cfg
 * @property {Store} store
 * @property {import('./paddle.js').Paddle} paddle
 * @property {(idToken: string) => Promise<string>} verifyToken  Firebase ID token → uid; throws when invalid
 * @property {() => number} [now]
 */

const ACTIVE = ['active', 'trialing', 'past_due'];
const TEAM_ID = /^[A-Za-z0-9_-]{1,128}$/;
const THROTTLE_MS = 3000;

/** @param {Billing | null} b */
export const isPaid = (b) => !!b && b.plan !== 'free' && ACTIVE.includes(b.status);

/** @param {Request} req */
async function body(req) {
  const text = await req.text();
  if (text.length > 4000) throw new HttpError(413, 'too-large', 'Request too large.');
  try {
    const v = JSON.parse(text || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return /** @type {Record<string, unknown>} */ (v);
  } catch {
    throw new HttpError(400, 'bad-json', 'Send a JSON object.');
  }
}

/**
 * Turns a Paddle subscription (from a webhook) into the team's billing record, or null when it is not ours.
 * @param {import('./config.js').Config} cfg @param {any} sub @param {number} eventAt @returns {{ teamId: string, billing: Billing } | null}
 */
export function billingFromSubscription(cfg, sub, eventAt) {
  const teamId = sub?.custom_data?.teamId;
  if (typeof teamId !== 'string' || !TEAM_ID.test(teamId)) return null;
  const item = Array.isArray(sub.items) ? sub.items.find((/** @type {any} */ i) => planForPrice(cfg, i?.price?.id ?? '')) : null;
  const found = item ? planForPrice(cfg, item.price.id) : null;
  if (!found) return null;
  const statuses = ['active', 'trialing', 'past_due', 'paused', 'canceled'];
  const status = statuses.includes(sub.status) ? sub.status : 'canceled';
  const end = Date.parse(sub.current_billing_period?.ends_at ?? '');
  return {
    teamId,
    billing: {
      plan: found.plan,
      status,
      seats: Math.max(1, Math.min(MAX_SEATS, Number(item.quantity) || 1)),
      interval: found.interval,
      currentPeriodEnd: Number.isFinite(end) ? end : 0,
      cancelAtPeriodEnd: sub.scheduled_change?.action === 'cancel',
      provider: 'paddle',
      customerId: String(sub.customer_id ?? '').slice(0, 64),
      subscriptionId: String(sub.id ?? '').slice(0, 64),
      eventAt,
    },
  };
}

/**
 * Whether an incoming record replaces the stored one.
 * @param {Billing | null} existing @param {Billing} next @returns {Billing | null}
 */
export function decide(existing, next) {
  if (!existing) return next;
  if (existing.subscriptionId === next.subscriptionId) return next.eventAt >= (existing.eventAt ?? 0) ? next : null;
  // A different subscription: an invoice or enterprise plan set by hand is never overwritten by checkout events,
  // and an old subscription ending never ends the team's current one.
  if (existing.provider !== 'paddle' && isPaid(existing)) return null;
  if (isPaid(existing) && !isPaid(next)) return null;
  return next;
}

/** @param {Deps} d */
export function createService(d) {
  const now = d.now ?? Date.now;

  /** @param {Request} req */
  async function caller(req) {
    const m = /^Bearer\s+(\S{20,4096})$/.exec(req.headers.get('authorization') ?? '');
    if (!m) throw new HttpError(401, 'signed-out', 'Sign in with crewai first.');
    try {
      return await d.verifyToken(m[1] ?? '');
    } catch {
      throw new HttpError(401, 'signed-out', 'Your sign-in expired. Restart crewai and try again.');
    }
  }

  /** A manager of an open team, who has not called in the last few seconds. @param {string} uid @param {unknown} teamId */
  async function managerOf(uid, teamId) {
    if (typeof teamId !== 'string' || !TEAM_ID.test(teamId)) throw new HttpError(400, 'bad-team', 'Say which team.');
    if (!(await d.store.throttle(uid, THROTTLE_MS))) throw new HttpError(429, 'slow-down', 'Wait a few seconds and try again.');
    const [team, member] = await Promise.all([d.store.team(teamId), d.store.member(teamId, uid)]);
    if (!team || !member) throw new HttpError(403, 'not-member', 'You are not in that team.');
    if (!team.open) throw new HttpError(403, 'closed', 'That team is closed.');
    if (member.role !== 'manager') throw new HttpError(403, 'not-manager', 'Only a manager can change the plan.');
    return team;
  }

  /** @param {unknown} v @param {number} min */
  function seatsOf(v, min) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_SEATS) {
      throw new HttpError(400, 'bad-seats', `Seats are a whole number from 1 to ${MAX_SEATS}.`);
    }
    if (v < min) throw new HttpError(400, 'too-few-seats', `The team has ${min} members, so it needs at least ${min} seats.`);
    return v;
  }

  return {
    /** POST /api/billing/checkout { teamId, plan, seats, interval } → { url } */
    async checkout(/** @type {Request} */ req) {
      const uid = await caller(req);
      const b = await body(req);
      const team = await managerOf(uid, b.teamId);
      const teamId = /** @type {string} */ (b.teamId);
      if (!PLANS.includes(/** @type {any} */ (b.plan))) throw new HttpError(400, 'bad-plan', `Choose a plan: ${PLANS.join(' or ')}.`);
      if (!INTERVALS.includes(/** @type {any} */ (b.interval))) throw new HttpError(400, 'bad-interval', 'Choose month or year.');
      const seats = seatsOf(b.seats, Math.max(1, team.memberCount));
      const current = await d.store.billing(teamId);
      if (isPaid(current)) {
        throw new HttpError(409, 'already-paid', `This team already has the ${current?.plan} plan. Change seats with /plan seats, or billing details with /plan manage.`);
      }
      const priceId = priceFor(d.cfg, String(b.plan), String(b.interval));
      if (!priceId) throw new HttpError(503, 'not-configured', 'That plan is not on sale yet.');
      const url = await d.paddle.createCheckout({ priceId, quantity: seats, customData: { teamId, uid } });
      return { url };
    },

    /** POST /api/billing/portal { teamId } → { url } for invoices, payment method and cancelling. */
    async portal(/** @type {Request} */ req) {
      const uid = await caller(req);
      const b = await body(req);
      await managerOf(uid, b.teamId);
      const current = await d.store.billing(/** @type {string} */ (b.teamId));
      if (!current || current.provider !== 'paddle' || !current.customerId) {
        throw new HttpError(404, 'no-subscription', 'This team has no card or UPI subscription to manage.');
      }
      return { url: await d.paddle.portalLink(current.customerId, current.subscriptionId ? [current.subscriptionId] : []) };
    },

    /** POST /api/billing/seats { teamId, seats } → changes the paid quantity now (prorated). */
    async seats(/** @type {Request} */ req) {
      const uid = await caller(req);
      const b = await body(req);
      const team = await managerOf(uid, b.teamId);
      const seats = seatsOf(b.seats, Math.max(1, team.memberCount));
      const current = await d.store.billing(/** @type {string} */ (b.teamId));
      if (!current || !isPaid(current) || current.provider !== 'paddle' || !current.subscriptionId) {
        throw new HttpError(404, 'no-subscription', 'This team has no paid subscription. Start one with /plan upgrade.');
      }
      if (current.seats === seats) return { message: `The team already has ${seats} seats.` };
      const priceId = priceFor(d.cfg, current.plan, current.interval);
      if (!priceId) throw new HttpError(503, 'not-configured', 'That plan is not on sale any more. Contact support.');
      await d.paddle.changeQuantity(current.subscriptionId, priceId, seats);
      return { message: `Seats change to ${seats}. The difference is charged or credited now, prorated.` };
    },

    /** POST /api/billing/webhook/paddle (Paddle → us). Always answers 200 to events it chose to ignore. */
    async webhook(/** @type {Request} */ req) {
      const raw = await req.text();
      if (raw.length > 256_000) throw new HttpError(413, 'too-large', 'Too large.');
      if (!verifySignature(req.headers.get('paddle-signature'), raw, d.cfg.webhookSecret, now())) {
        throw new HttpError(401, 'bad-signature', 'Signature check failed.');
      }
      /** @type {any} */
      let evt;
      try {
        evt = JSON.parse(raw);
      } catch {
        throw new HttpError(400, 'bad-json', 'Not JSON.');
      }
      const id = evt?.event_id;
      const type = String(evt?.event_type ?? '');
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, 'bad-event', 'No event id.');
      if (!type.startsWith('subscription.')) return { result: 'ignored', type };
      const at = Date.parse(evt.occurred_at ?? '');
      const found = billingFromSubscription(d.cfg, evt.data, Number.isFinite(at) ? at : now());
      if (!found) return { result: 'ignored', type };
      const team = await d.store.team(found.teamId);
      if (!team) return { result: 'ignored', type };
      const result = await d.store.applyEvent(id, type, found.teamId, (existing) => decide(existing, found.billing));
      return { result, type };
    },
  };
}
