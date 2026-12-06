// @ts-check
// Wraps a service action as a Vercel Function (Web Request → Response). Logs carry codes, never tokens or bodies.
import { createAuthService } from './auth.js';
import { loadConfig } from './config.js';
import { adminApp, authStore, firestoreStore, tokenMinter, tokenVerifier, userLookup } from './firestore.js';
import { paddleClient, ProviderError } from './paddle.js';
import { createService, HttpError } from './service.js';

/** @typedef {ReturnType<typeof createService> & ReturnType<typeof createAuthService>} Services */

/** @type {Services | null} */
let services = null;
/** @returns {Services} */
function get() {
  if (!services) {
    const cfg = loadConfig();
    const app = adminApp();
    const verifyToken = tokenVerifier(app);
    services = {
      ...createService({ cfg, store: firestoreStore(app), paddle: paddleClient(cfg), verifyToken }),
      ...createAuthService({ store: authStore(app), verifyToken, mintToken: tokenMinter(app), user: userLookup(app) }),
    };
  }
  return services;
}

/** @param {unknown} data @param {number} status */
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

/**
 * @param {keyof Services} action
 * @param {() => Partial<Services>} [make]  for tests
 */
export function handle(action, make = get) {
  return async (/** @type {Request} */ req) => {
    try {
      const fn = make()[action];
      if (!fn) throw new HttpError(404, 'not-found', 'Not found.');
      return json(await /** @type {(r: Request) => Promise<unknown>} */ (fn)(req));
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
