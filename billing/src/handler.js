// @ts-check
// Wraps a service action as a Vercel Function (Web Request → Response). Logs carry codes, never tokens or bodies.
import { loadConfig } from './config.js';
import { adminApp, firestoreStore, tokenVerifier } from './firestore.js';
import { paddleClient, ProviderError } from './paddle.js';
import { createService, HttpError } from './service.js';

/** @type {ReturnType<typeof createService> | null} */
let service = null;
function get() {
  if (!service) {
    const cfg = loadConfig();
    const app = adminApp();
    service = createService({ cfg, store: firestoreStore(app), paddle: paddleClient(cfg), verifyToken: tokenVerifier(app) });
  }
  return service;
}

/** @param {unknown} data @param {number} status */
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

/**
 * @param {'checkout' | 'portal' | 'add' | 'remove' | 'change' | 'webhook'} action
 * @param {() => ReturnType<typeof createService>} [make]  for tests
 */
export function handle(action, make = get) {
  return async (/** @type {Request} */ req) => {
    try {
      return json(await make()[action](req));
    } catch (e) {
      if (e instanceof HttpError) {
        if (action === 'webhook') console.warn(`billing webhook refused: ${e.code}`);
        return json({ error: e.code, message: e.message }, e.status);
      }
      if (e instanceof ProviderError) {
        console.error(`billing ${action}: provider ${e.status} ${e.code}`);
        return json({ error: 'provider', message: 'The payment provider did not answer. Try again in a minute.' }, 502);
      }
      console.error(`billing ${action}: ${e instanceof Error ? e.name : 'error'}`);
      // A 500 makes Paddle retry the webhook later.
      return json({ error: 'internal', message: 'Something went wrong. Try again.' }, 500);
    }
  };
}
