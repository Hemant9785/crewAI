// @ts-check
// Settings come only from environment variables (Vercel project settings). Nothing secret is in the repository.

/** @typedef {'team' | 'business'} PaidPlan */
/** @typedef {'month' | 'year'} Interval */

/** Plans sold through checkout. Enterprise is sold by invoice (scripts/set-plan.mjs). */
export const PLANS = /** @type {const} */ (['team', 'business']);
export const INTERVALS = /** @type {const} */ (['month', 'year']);
export const MAX_SEATS = 1000;

/**
 * @typedef {object} Config
 * @property {boolean} sandbox
 * @property {string} paddleApi
 * @property {string} paddleKey
 * @property {string} webhookSecret
 * @property {Record<string, string>} prices  `${plan}:${interval}` → Paddle price id
 */

/** @param {Record<string, string | undefined>} env @returns {Config} */
export function loadConfig(env = process.env) {
  const sandbox = (env.PADDLE_ENV ?? 'sandbox').trim() !== 'production';
  /** @type {Record<string, string>} */
  const prices = {};
  for (const plan of PLANS) {
    for (const interval of INTERVALS) {
      const id = (env[`PADDLE_PRICE_${plan.toUpperCase()}_${interval.toUpperCase()}`] ?? '').trim();
      if (id) prices[`${plan}:${interval}`] = id;
    }
  }
  return {
    sandbox,
    paddleApi: sandbox ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com',
    paddleKey: (env.PADDLE_API_KEY ?? '').trim(),
    webhookSecret: (env.PADDLE_WEBHOOK_SECRET ?? '').trim(),
    prices,
  };
}

/** @param {Config} cfg @param {string} plan @param {string} interval */
export function priceFor(cfg, plan, interval) {
  return cfg.prices[`${plan}:${interval}`] ?? '';
}

/** @param {Config} cfg @param {string} priceId @returns {{ plan: PaidPlan, interval: Interval } | null} */
export function planForPrice(cfg, priceId) {
  for (const [key, id] of Object.entries(cfg.prices)) {
    if (id !== priceId) continue;
    const [plan, interval] = key.split(':');
    return { plan: /** @type {PaidPlan} */ (plan), interval: /** @type {Interval} */ (interval) };
  }
  return null;
}
