// @ts-check
// Settings come only from environment variables (Vercel project settings). Nothing secret is in the repository.

/** @typedef {'starter' | 'pro'} PaidPlan */

/**
 * Plans sold through checkout, monthly only. A plan belongs to one person (the manager who paid) and covers up to
 * `teams` of the teams they manage, each with up to `members` members. Enterprise is sold by invoice (scripts/set-plan.mjs).
 * The same numbers are in the app (app/src/types.ts) and on the website.
 */
export const PLAN_LIMITS = /** @type {const} */ ({
  starter: { teams: 1, members: 10 },
  pro: { teams: 5, members: 10 },
});
export const PLANS = /** @type {PaidPlan[]} */ (Object.keys(PLAN_LIMITS));

/**
 * @typedef {object} Config
 * @property {boolean} sandbox
 * @property {string} paddleApi
 * @property {string} paddleKey
 * @property {string} webhookSecret
 * @property {Record<string, string>} prices  `${plan}` (with the free first month) and `${plan}:notrial` → the Paddle price sold
 * @property {Record<string, PaidPlan>} known  every Paddle price id this service recognises → its plan, including retired
 *   prices that existing subscriptions may still be on
 */

/** @param {Record<string, string | undefined>} env @returns {Config} */
export function loadConfig(env = process.env) {
  const sandbox = (env.PADDLE_ENV ?? 'sandbox').trim() !== 'production';
  /** @type {Record<string, string>} */
  const prices = {};
  /** @type {Record<string, PaidPlan>} */
  const known = {};
  // Each setting is a comma-separated list: the first price is sold, the rest are older prices still recognised, so
  // a subscription on a retired price keeps working after a price change.
  const ids = (/** @type {string} */ name) => (env[name] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const plan of PLANS) {
    const trial = ids(`PADDLE_PRICE_${plan.toUpperCase()}`);
    const plain = ids(`PADDLE_PRICE_${plan.toUpperCase()}_NOTRIAL`);
    if (trial[0]) prices[plan] = trial[0];
    if (plain[0]) prices[`${plan}:notrial`] = plain[0];
    for (const id of [...trial, ...plain]) known[id] = plan;
  }
  return {
    sandbox,
    paddleApi: sandbox ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com',
    paddleKey: (env.PADDLE_API_KEY ?? '').trim(),
    webhookSecret: (env.PADDLE_WEBHOOK_SECRET ?? '').trim(),
    prices,
    known,
  };
}

/**
 * The price to sell: with the free first month unless this person already had one.
 * @param {Config} cfg @param {string} plan @param {boolean} hadTrial
 */
export function priceFor(cfg, plan, hadTrial) {
  return (hadTrial ? cfg.prices[`${plan}:notrial`] : cfg.prices[plan]) ?? cfg.prices[`${plan}:notrial`] ?? '';
}

/** @param {Config} cfg @param {string} priceId @returns {PaidPlan | null} */
export function planForPrice(cfg, priceId) {
  if (!priceId || !Object.hasOwn(cfg.known, priceId)) return null;
  return cfg.known[priceId] ?? null;
}
