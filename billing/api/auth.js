// @ts-check
// Every /api/auth/* route in one function (the Vercel Hobby plan allows 12 per deployment). vercel.json rewrites
// /api/auth/<route> here as ?route=<route>.
import { handle } from '../src/handler.js';

/** @type {Record<string, Parameters<typeof handle>[0]>} */
const ROUTES = {
  'cli/approve': 'cliApprove', // the website asks for a one-time code for crewai
  'cli/token': 'cliToken', // crewai trades the code and its verifier for a session
  'cli/refresh': 'cliRefresh', // crewai trades its session for a sign-in token at each start
  'cli/logout': 'cliLogout', // crewai logout
  sessions: 'sessions', // the website lists the computers crewai is signed in on
  'sessions/revoke': 'revokeSession', // the website signs crewai out on one computer
};
const handlers = Object.fromEntries(Object.entries(ROUTES).map(([r, a]) => [r, handle(a)]));

/** @param {Request} req */
export function routeOf(req) {
  const url = new URL(req.url);
  const q = url.searchParams.get('route');
  if (q) return q;
  return url.pathname.replace(/^\/api\/auth\/?/, '').replace(/\/$/, '');
}

export async function POST(/** @type {Request} */ req) {
  const h = Object.hasOwn(handlers, routeOf(req)) ? handlers[routeOf(req)] : null;
  if (!h) return new Response(JSON.stringify({ error: 'not-found', message: 'Not found.' }), { status: 404, headers: { 'content-type': 'application/json' } });
  return h(req);
}
