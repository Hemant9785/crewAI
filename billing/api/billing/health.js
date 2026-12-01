// @ts-check
import { loadConfig } from '../../src/config.js';

/** Says whether the service is configured, without revealing any value. */
export function GET() {
  const cfg = loadConfig();
  const body = {
    ok: true,
    mode: cfg.sandbox ? 'sandbox' : 'production',
    paddleKey: !!cfg.paddleKey,
    webhookSecret: !!cfg.webhookSecret,
    firebase: !!process.env.FIREBASE_SERVICE_ACCOUNT,
    prices: Object.keys(cfg.prices),
  };
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
