// @ts-check
// Paddle Billing API (v1) and webhook signatures. Card numbers, UPI handles and bank details never reach us:
// checkout and the customer portal are pages hosted by Paddle.
import { createHmac, timingSafeEqual } from 'node:crypto';

export class ProviderError extends Error {
  /** @param {number} status @param {string} code */
  constructor(status, code) {
    super(`Paddle answered ${status} (${code})`);
    this.status = status;
    this.code = code;
  }
}

/**
 * Checks a `Paddle-Signature` header (`ts=…;h1=…`) against the raw body: HMAC-SHA256 of `${ts}:${body}` with the
 * webhook secret, and a timestamp no more than `toleranceSec` from now (stops replays of old deliveries).
 * @param {string | null} header @param {string} raw @param {string} secret @param {number} nowMs
 */
export function verifySignature(header, raw, secret, nowMs, toleranceSec = 300) {
  if (!header || !secret) return false;
  /** @type {string[]} */
  const h1 = [];
  let ts = NaN;
  for (const part of header.split(';')) {
    const [k, v] = part.split('=', 2).map((s) => s.trim());
    if (k === 'ts' && v && /^\d{1,12}$/.test(v)) ts = Number(v);
    if (k === 'h1' && v && /^[0-9a-f]{64}$/i.test(v)) h1.push(v.toLowerCase());
  }
  if (!Number.isFinite(ts) || h1.length === 0) return false;
  if (Math.abs(nowMs / 1000 - ts) > toleranceSec) return false;
  const want = Buffer.from(createHmac('sha256', secret).update(`${ts}:${raw}`).digest('hex'));
  return h1.some((got) => timingSafeEqual(Buffer.from(got), want));
}

/** The signature header Paddle would send, for tests and the local simulator. @param {string} raw @param {string} secret @param {number} nowMs */
export function signForTest(raw, secret, nowMs) {
  const ts = Math.floor(nowMs / 1000);
  return `ts=${ts};h1=${createHmac('sha256', secret).update(`${ts}:${raw}`).digest('hex')}`;
}

/**
 * @typedef {object} Paddle
 * @property {(i: { priceId: string, quantity: number, customData: Record<string, string> }) => Promise<{ url: string, transactionId: string }>} createCheckout
 *   A draft transaction: its id (the website opens it with Paddle.js) and its checkout link (the default payment link page).
 * @property {(customerId: string, subscriptionIds: string[]) => Promise<string>} portalLink
 * @property {(subscriptionId: string, priceId: string, billing: 'prorated_immediately' | 'do_not_bill') => Promise<void>} changePlan
 */

/** @param {import('./config.js').Config} cfg @param {typeof fetch} fetchImpl @returns {Paddle} */
export function paddleClient(cfg, fetchImpl = fetch) {
  /** @param {string} method @param {string} path @param {unknown} [body] */
  async function call(method, path, body) {
    if (!cfg.paddleKey) throw new ProviderError(503, 'not_configured');
    const res = await fetchImpl(cfg.paddleApi + path, {
      method,
      headers: { Authorization: `Bearer ${cfg.paddleKey}`, 'Content-Type': 'application/json', 'Paddle-Version': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    /** @type {any} */
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new ProviderError(res.status, String(json?.error?.code ?? 'error'));
    return json?.data;
  }
  return {
    async createCheckout({ priceId, quantity, customData }) {
      const data = await call('POST', '/transactions', {
        items: [{ price_id: priceId, quantity }],
        custom_data: customData,
        collection_mode: 'automatic',
      });
      const url = data?.checkout?.url;
      const transactionId = data?.id;
      if (typeof url !== 'string' || !url.startsWith('https://')) throw new ProviderError(502, 'no_checkout_url');
      if (typeof transactionId !== 'string' || !/^txn_\w+$/.test(transactionId)) throw new ProviderError(502, 'no_transaction_id');
      return { url, transactionId };
    },
    async portalLink(customerId, subscriptionIds) {
      const data = await call('POST', `/customers/${encodeURIComponent(customerId)}/portal-sessions`, { subscription_ids: subscriptionIds });
      const url = data?.urls?.general?.overview;
      if (typeof url !== 'string' || !url.startsWith('https://')) throw new ProviderError(502, 'no_portal_url');
      return url;
    },
    async changePlan(subscriptionId, priceId, billing) {
      await call('PATCH', `/subscriptions/${encodeURIComponent(subscriptionId)}`, {
        items: [{ price_id: priceId, quantity: 1 }],
        proration_billing_mode: billing,
      });
    },
  };
}
