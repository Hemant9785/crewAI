// @ts-check
// What the billing endpoints do, without HTTP plumbing or Firebase details, so it can be tested with fakes.
//
// A plan belongs to one person: the manager who paid (`accounts/{uid}`). It covers up to `teamsLimit` of the teams
// they manage. Each covered team gets `billing/{teamId}`, which the app and the Firestore rules read: up to
// `seats` members and unlimited teammate questions while the plan is paid.
import { PLAN_LIMITS, PLANS, planForPrice, priceFor } from './config.js';
import { verifySignature } from './paddle.js';

export class HttpError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @typedef {'active' | 'trialing' | 'past_due' | 'paused' | 'canceled'} Status */

/**
 * A person's plan, at `accounts/{uid}`. Written only by this service (and scripts/set-plan.mjs); the owner can read it.
 * @typedef {object} Account
 * @property {'starter' | 'pro' | 'enterprise'} plan
 * @property {Status} status
 * @property {number} teamsLimit
 * @property {number} membersPerTeam
 * @property {string[]} teams  team ids the plan covers, in the order they were added
 * @property {'paddle' | 'invoice'} provider
 * @property {string} customerId
 * @property {string} subscriptionId
 * @property {number} currentPeriodEnd  milliseconds, 0 when unknown
 * @property {boolean} cancelAtPeriodEnd
 * @property {number} trialEnd  milliseconds, 0 when not in the free month
 * @property {boolean} hadTrial  the free first month is given once per person
 * @property {number} eventAt  when the provider event happened, to ignore events that arrive out of order
 */

/**
 * The record the app reads at `billing/{teamId}`.
 * @typedef {object} Billing
 * @property {'free' | 'starter' | 'pro' | 'enterprise' | 'team' | 'business'} plan
 * @property {Status} status
 * @property {number} seats  members the team may have
 * @property {'month' | 'year' | ''} interval
 * @property {number} currentPeriodEnd
 * @property {boolean} cancelAtPeriodEnd
 * @property {'paddle' | 'razorpay' | 'invoice'} provider
 * @property {string} ownerUid  whose plan covers the team ('' for invoice plans set per team)
 * @property {string} subscriptionId
 * @property {number} eventAt
 */

/**
 * @typedef {object} State
 * @property {Account | null} account
 * @property {Record<string, Billing | null>} billings  for every team in the account and every extra team asked for
 */
/**
 * @typedef {object} Change
 * @property {Account | null} account  null leaves it as it is
 * @property {Record<string, Billing | null>} billings  null deletes `billing/{teamId}`
 */

/**
 * @typedef {object} Store
 * @property {(teamId: string) => Promise<{ open: boolean, memberCount: number, name?: string } | null>} team
 * @property {(uid: string) => Promise<string[]>} myTeams  ids of the teams this person is in (newest first, at most 50)
 * @property {(teamId: string, month: string) => Promise<number>} usage  teammate questions asked in a month ("2026-12")
 * @property {(uid: string) => Promise<number>} ownedCount  open teams this person owns
 * @property {(teamId: string, uid: string) => Promise<{ role: string } | null>} member
 * @property {(teamId: string) => Promise<Billing | null>} billing
 * @property {(uid: string) => Promise<Account | null>} account
 * @property {(uid: string, ms: number) => Promise<boolean>} throttle  false when this person called within `ms`
 * @property {(i: { uid: string, teams: string[], eventId?: string, type?: string }, fn: (s: State) => Change | null) => Promise<'applied' | 'ignored' | 'duplicate'>} transact
 *   In one transaction: read the account and the billing of its teams plus `teams`, then write what `fn` returns.
 *   With an event id, a repeated id is skipped ('duplicate') and every id is recorded once.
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
const STATUSES = ['active', 'trialing', 'past_due', 'paused', 'canceled'];
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const THROTTLE_MS = 3000;
const NAME = { starter: 'Starter', pro: 'Pro', enterprise: 'Enterprise' };
/** The Free plan's limits per team (the same numbers are in the app and firestore.rules). */
/** The Free plan. The same numbers are in the app (FREE_PLAN), firestore.rules and the website; a test checks. */
export const FREE = { members: 3, questions: 50 };

/** @param {{ plan: string, status: string } | null | undefined} b */
export const isPaid = (b) => !!b && b.plan !== 'free' && ACTIVE.includes(b.status);

/** The team record an account's plan gives each team it covers. @param {Account} a @param {string} uid @returns {Billing} */
export function teamBilling(a, uid) {
  return {
    plan: a.plan, status: a.status, seats: a.membersPerTeam, interval: a.provider === 'paddle' ? 'month' : '',
    currentPeriodEnd: a.currentPeriodEnd, cancelAtPeriodEnd: a.cancelAtPeriodEnd, provider: a.provider,
    ownerUid: uid, subscriptionId: a.subscriptionId, eventAt: a.eventAt,
  };
}

/** Whether a team's record may be written from `uid`'s plan: not when another plan (or an invoice plan) pays for it. */
const ownedOrFree = (/** @type {Billing | null} */ b, /** @type {string} */ uid) => !b || !isPaid(b) || b.ownerUid === uid;

/**
 * Writes the account and the record of every team it covers. Teams beyond the plan's limit fall back to Free.
 * @param {State} s @param {Account} a @param {string} uid @param {string[]} [dropped] teams no longer covered
 * @returns {Change}
 */
export function fanOut(s, a, uid, dropped = []) {
  /** @type {Record<string, Billing | null>} */
  const billings = {};
  a.teams.forEach((t, i) => {
    if (!ownedOrFree(s.billings[t] ?? null, uid)) return;
    billings[t] = i < a.teamsLimit ? teamBilling(a, uid) : null;
  });
  for (const t of dropped) if (ownedOrFree(s.billings[t] ?? null, uid)) billings[t] = null;
  return { account: a, billings };
}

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
 * A Paddle subscription (from a webhook) as the owner's account, or null when it is not ours.
 * @param {import('./config.js').Config} cfg @param {any} sub @param {number} eventAt
 * @returns {{ uid: string, teamId: string, account: Account } | null}
 */
export function accountFromSubscription(cfg, sub, eventAt) {
  const uid = sub?.custom_data?.uid;
  if (typeof uid !== 'string' || !ID.test(uid)) return null;
  const teamId = typeof sub.custom_data.teamId === 'string' && ID.test(sub.custom_data.teamId) ? sub.custom_data.teamId : '';
  const item = Array.isArray(sub.items) ? sub.items.find((/** @type {any} */ i) => planForPrice(cfg, i?.price?.id ?? '')) : null;
  const plan = item ? planForPrice(cfg, item.price.id) : null;
  if (!plan) return null;
  const end = Date.parse(sub.current_billing_period?.ends_at ?? '');
  const status = STATUSES.includes(sub.status) ? /** @type {Status} */ (sub.status) : 'canceled';
  return {
    uid,
    teamId,
    account: {
      plan, status, teamsLimit: PLAN_LIMITS[plan].teams, membersPerTeam: PLAN_LIMITS[plan].members, teams: [],
      provider: 'paddle', customerId: String(sub.customer_id ?? '').slice(0, 64), subscriptionId: String(sub.id ?? '').slice(0, 64),
      currentPeriodEnd: Number.isFinite(end) ? end : 0, cancelAtPeriodEnd: sub.scheduled_change?.action === 'cancel',
      trialEnd: status === 'trialing' && Number.isFinite(end) ? end : 0, hadTrial: true, eventAt,
    },
  };
}

/**
 * The account after an event, or null to ignore it. Teams carry over; the first event adds the team that paid, or,
 * when checkout named no team, the teams the buyer manages (`auto`, up to the plan's limit), so a plan never starts
 * out covering nothing.
 * @param {Account | null} existing @param {Account} next @param {string} teamId @param {string[]} [auto]
 * @returns {Account | null}
 */
export function decide(existing, next, teamId, auto = []) {
  if (existing) {
    if (existing.subscriptionId === next.subscriptionId) {
      if (next.eventAt < (existing.eventAt ?? 0)) return null;
    } else {
      // A plan set by invoice is never overwritten by checkout events, and an old subscription ending never ends
      // the person's current one.
      if (existing.provider !== 'paddle' && isPaid(existing)) return null;
      if (isPaid(existing) && !isPaid(next)) return null;
    }
  }
  const teams = [...(existing?.teams ?? [])];
  if (teams.length === 0 && teamId) teams.push(teamId);
  const fresh = !existing || existing.subscriptionId !== next.subscriptionId;
  if (teams.length === 0 && fresh && isPaid(next)) teams.push(...auto.slice(0, next.teamsLimit));
  return { ...next, teams };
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

  /** @param {string} uid */
  async function slowDown(uid) {
    if (!(await d.store.throttle(uid, THROTTLE_MS))) throw new HttpError(429, 'slow-down', 'Wait a few seconds and try again.');
  }

  /** @param {unknown} teamId */
  function teamIdOf(teamId) {
    if (typeof teamId !== 'string' || !ID.test(teamId)) throw new HttpError(400, 'bad-team', 'Say which team.');
    return teamId;
  }

  /** A manager of an open team. @param {string} uid @param {string} teamId */
  async function managerOf(uid, teamId) {
    const [team, member] = await Promise.all([d.store.team(teamId), d.store.member(teamId, uid)]);
    if (!team || !member) throw new HttpError(403, 'not-member', 'You are not in that team.');
    if (!team.open) throw new HttpError(403, 'closed', 'That team is closed.');
    if (member.role !== 'manager') throw new HttpError(403, 'not-manager', 'Only a manager can put a team on a plan.');
    return team;
  }

  /** @param {{ memberCount: number }} team @param {number} limit */
  function fits(team, limit) {
    if (team.memberCount > limit) {
      throw new HttpError(409, 'too-many-members', `This team has ${team.memberCount} members; plans cover up to ${limit} per team. For bigger teams, ask about Enterprise.`);
    }
  }

  /**
   * Teams a new plan can cover when checkout named none: open teams this person manages that fit the plan and are not
   * paid for by someone else, newest first, up to the plan's limit. Looked up only for a subscription the account
   * does not have yet, and only when the account covers no team.
   * @param {string} uid @param {Account} next @returns {Promise<string[]>}
   */
  async function coverable(uid, next) {
    if (!isPaid(next)) return [];
    const existing = await d.store.account(uid);
    if (existing && (existing.subscriptionId === next.subscriptionId || existing.teams.length)) return [];
    const ids = (await d.store.myTeams(uid)).slice(0, 50);
    const ok = await Promise.all(ids.map(async (id) => {
      const [team, member, bill] = await Promise.all([d.store.team(id), d.store.member(id, uid), d.store.billing(id)]);
      return !!team && team.open && member?.role === 'manager' && team.memberCount <= next.membersPerTeam && ownedOrFree(bill, uid);
    }));
    return ids.filter((_, i) => ok[i]).slice(0, next.teamsLimit);
  }

  /** @param {Account} a */
  const summary = (a) => `${NAME[a.plan]} plan (${a.teams.length} of ${a.teamsLimit} team${a.teamsLimit === 1 ? '' : 's'} used)`;

  return {
    /**
     * POST /api/billing/checkout { plan, teamId? } → { url, transactionId }. Starts a plan for the caller. With a team
     * (they must manage it) the plan covers it at once; without one, they add teams later with /plan add.
     */
    async checkout(/** @type {Request} */ req) {
      const uid = await caller(req);
      const b = await body(req);
      const teamId = b.teamId === undefined || b.teamId === '' ? '' : teamIdOf(b.teamId);
      if (!PLANS.includes(/** @type {any} */ (b.plan))) throw new HttpError(400, 'bad-plan', `Choose a plan: ${PLANS.join(' or ')}.`);
      const plan = /** @type {import('./config.js').PaidPlan} */ (b.plan);
      await slowDown(uid);
      const team = teamId ? await managerOf(uid, teamId) : null;
      if (team) fits(team, PLAN_LIMITS[plan].members);
      const [account, current] = await Promise.all([d.store.account(uid), teamId ? d.store.billing(teamId) : Promise.resolve(null)]);
      if (account && isPaid(account)) {
        throw new HttpError(409, 'already-subscribed', `You already have the ${summary(account)}. Put a team on it with /plan add, or switch plans with /plan change.`);
      }
      if (isPaid(current)) throw new HttpError(409, 'already-paid', 'This team is already on a paid plan.');
      const priceId = priceFor(d.cfg, plan, !!account?.hadTrial);
      if (!priceId) throw new HttpError(503, 'not-configured', 'That plan is not on sale yet.');
      const { url, transactionId } = await d.paddle.createCheckout({ priceId, quantity: 1, customData: { uid, teamId, plan } });
      return { url, transactionId, message: account?.hadTrial ? 'Checkout link ready.' : 'Checkout link ready. The first month is free.' };
    },

    /**
     * POST /api/billing/account → the caller's plan and the teams they are in, for the website's account page.
     * Team names are shown only to members of those teams (the list comes from the caller's own memberships).
     */
    async account(/** @type {Request} */ req) {
      const uid = await caller(req);
      await body(req);
      const d0 = new Date(now());
      const month = `${d0.getUTCFullYear()}-${d0.getUTCMonth() + 1}`;
      const [a, ids, owned] = await Promise.all([d.store.account(uid), d.store.myTeams(uid), d.store.ownedCount(uid)]);
      const teams = (await Promise.all(ids.slice(0, 50).map(async (id) => {
        const [t, m, bill] = await Promise.all([d.store.team(id), d.store.member(id, uid), d.store.billing(id)]);
        if (!t || !m || !t.open) return null;
        const paid = isPaid(bill);
        return {
          id, name: String(t.name ?? '').slice(0, 80), role: m.role === 'manager' ? 'manager' : 'member', members: t.memberCount,
          plan: paid ? String(bill?.plan) : 'free', onMyPlan: !!a && a.teams.includes(id),
          seats: paid ? Number(bill?.seats ?? 0) : FREE.members,
          questions: await d.store.usage(id, month), questionLimit: paid ? 0 : FREE.questions,
        };
      }))).filter((t) => t !== null);
      const plan = a
        ? {
            plan: a.plan, name: NAME[a.plan], status: a.status, paid: isPaid(a), teamsLimit: a.teamsLimit, teamsUsed: a.teams.length,
            membersPerTeam: a.membersPerTeam, currentPeriodEnd: a.currentPeriodEnd, cancelAtPeriodEnd: a.cancelAtPeriodEnd,
            trialEnd: a.trialEnd, manageable: a.provider === 'paddle' && !!a.customerId,
          }
        : null;
      const ownedLimit = a && isPaid(a) ? a.teamsLimit : 1;
      return { plan, teams, hadTrial: !!a?.hadTrial, owned: { teams: owned, limit: ownedLimit }, month };
    },

    /** POST /api/billing/add { teamId } → puts another team the caller manages on their plan. */
    async add(/** @type {Request} */ req) {
      const uid = await caller(req);
      const teamId = teamIdOf((await body(req)).teamId);
      await slowDown(uid);
      const team = await managerOf(uid, teamId);
      const account = await d.store.account(uid);
      if (!account || !isPaid(account)) throw new HttpError(404, 'no-subscription', 'You have no paid plan. Start one with /plan upgrade.');
      fits(team, account.membersPerTeam);
      /** @type {HttpError | null} */
      let refused = null;
      let already = false;
      await d.store.transact({ uid, teams: [teamId] }, (s) => {
        const a = s.account;
        if (!a || !isPaid(a)) return (refused = new HttpError(404, 'no-subscription', 'You have no paid plan.')), null;
        if (a.teams.includes(teamId)) return (already = true), null;
        if (a.teams.length >= a.teamsLimit) {
          return (refused = new HttpError(409, 'plan-full', `Your ${summary(a)} has no team left. Remove one with /plan remove in that team${a.plan === 'starter' ? ', or switch to Pro (5 teams) with /plan change pro' : ''}.`)), null;
        }
        if (!ownedOrFree(s.billings[teamId] ?? null, uid)) return (refused = new HttpError(409, 'already-paid', 'This team is already on someone else\'s plan.')), null;
        return fanOut(s, { ...a, teams: [...a.teams, teamId] }, uid);
      });
      if (refused) throw refused;
      if (already) return { message: 'This team is already on your plan.' };
      return { message: `This team is now on your ${NAME[account.plan]} plan: up to ${account.membersPerTeam} members and unlimited teammate questions.` };
    },

    /** POST /api/billing/remove { teamId } → takes a team off the caller's plan (it goes back to Free). */
    async remove(/** @type {Request} */ req) {
      const uid = await caller(req);
      const teamId = teamIdOf((await body(req)).teamId);
      await slowDown(uid);
      let found = false;
      await d.store.transact({ uid, teams: [teamId] }, (s) => {
        const a = s.account;
        if (!a || !a.teams.includes(teamId)) return null;
        found = true;
        return fanOut(s, { ...a, teams: a.teams.filter((t) => t !== teamId) }, uid, [teamId]);
      });
      if (!found) throw new HttpError(404, 'not-on-plan', 'This team is not on your plan.');
      return { message: 'This team is off your plan and back on Free (up to 3 members, 50 teammate questions a month). Nothing was deleted.' };
    },

    /** POST /api/billing/change { plan } → switches the caller's subscription between Starter and Pro. */
    async change(/** @type {Request} */ req) {
      const uid = await caller(req);
      const b = await body(req);
      if (!PLANS.includes(/** @type {any} */ (b.plan))) throw new HttpError(400, 'bad-plan', `Choose a plan: ${PLANS.join(' or ')}.`);
      const plan = /** @type {import('./config.js').PaidPlan} */ (b.plan);
      await slowDown(uid);
      const account = await d.store.account(uid);
      if (!account || !isPaid(account) || account.provider !== 'paddle' || !account.subscriptionId) {
        throw new HttpError(404, 'no-subscription', 'You have no card or UPI plan to change. Start one with /plan upgrade.');
      }
      if (account.plan === plan) return { message: `You already have the ${NAME[plan]} plan.` };
      if (account.teams.length > PLAN_LIMITS[plan].teams) {
        throw new HttpError(409, 'too-many-teams', `${NAME[plan]} covers ${PLAN_LIMITS[plan].teams} team, and your plan has ${account.teams.length}. Remove teams with /plan remove first.`);
      }
      const priceId = priceFor(d.cfg, plan, true);
      if (!priceId) throw new HttpError(503, 'not-configured', 'That plan is not on sale yet.');
      const trialing = account.status === 'trialing';
      await d.paddle.changePlan(account.subscriptionId, priceId, trialing ? 'do_not_bill' : 'prorated_immediately');
      return {
        message: trialing
          ? `Switching to ${NAME[plan]}. You are still in the free month; the new price applies when it ends.`
          : `Switching to ${NAME[plan]}. The difference is charged or credited now, prorated. Check with /plan in a minute.`,
      };
    },

    /** POST /api/billing/portal → { url } for invoices, payment method and cancelling the caller's plan. */
    async portal(/** @type {Request} */ req) {
      const uid = await caller(req);
      await body(req);
      await slowDown(uid);
      const a = await d.store.account(uid);
      if (!a || a.provider !== 'paddle' || !a.customerId) throw new HttpError(404, 'no-subscription', 'You have no card or UPI plan to manage.');
      return { url: await d.paddle.portalLink(a.customerId, a.subscriptionId ? [a.subscriptionId] : []) };
    },

    /** POST /api/billing/webhook/paddle (Paddle → us). Answers 200 to events it chose to ignore. */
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
      if (typeof id !== 'string' || !ID.test(id)) throw new HttpError(400, 'bad-event', 'No event id.');
      if (!type.startsWith('subscription.')) return { result: 'ignored', type };
      const at = Date.parse(evt.occurred_at ?? '');
      const found = accountFromSubscription(d.cfg, evt.data, Number.isFinite(at) ? at : now());
      if (!found) return { result: 'ignored', type };
      const teamId = found.teamId && (await d.store.team(found.teamId)) ? found.teamId : '';
      const auto = teamId ? [] : await coverable(found.uid, found.account);
      const result = await d.store.transact({ uid: found.uid, teams: teamId ? [teamId] : auto, eventId: id, type }, (s) => {
        const next = decide(s.account, found.account, teamId, auto);
        return next ? fanOut(s, next, found.uid) : null;
      });
      return { result, type };
    },
  };
}
