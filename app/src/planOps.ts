// `/plan` in the chat window and `crewai plan` on the command line: see the team's plan, or (managers) get a link to
// start a plan, put teams on it or take them off, switch plans, or manage billing. Links are shown, never opened,
// and nobody pays on anyone's behalf.
import type { PlanRequest } from './commands.js';
import { OpsError, type TeamView } from './ops.js';
import { planLines } from './plans.js';
import type { BillingAction, PlanInfo } from './types.js';

export interface PlanResult {
  text: string;
  info: PlanInfo;
  url?: string;
}

/** Shows the plan, or asks the billing service for a link or a change. */
export async function runPlan(view: Pick<TeamView, 'backend' | 'teamId' | 'me'>, teamName: string, req: PlanRequest): Promise<PlanResult> {
  const { backend, teamId, me } = view;
  const info = await backend.getPlan(teamId);
  const manager = me.role === 'manager';
  if (req.sub === 'show') return { text: planLines(teamName, info, manager, me.uid).join('\n'), info };
  // Taking a team off your own plan and managing your own billing do not need the manager role.
  if (!manager && req.sub !== 'remove' && req.sub !== 'manage' && req.sub !== 'change') {
    throw new OpsError('not-a-manager', 'Only a manager can put a team on a plan. Type /plan to see it.');
  }

  let action: BillingAction;
  let intro = '';
  if (req.sub === 'upgrade') {
    const plan = req.plan ?? 'starter';
    action = { kind: 'upgrade', plan };
    intro = `${plan === 'pro' ? 'Pro (5 teams' : 'Starter (1 team'}, up to 10 members each, unlimited questions), monthly. ` +
      'Open this link in your browser to see the price with tax and pay by card, UPI, PayPal or another local method:';
  } else if (req.sub === 'manage') {
    action = { kind: 'manage' };
    intro = 'Open this link to see invoices, change the payment method or cancel:';
  } else if (req.sub === 'change') {
    action = { kind: 'change', plan: req.plan };
  } else {
    action = { kind: req.sub };
  }
  const res = await backend.billing(teamId, action);
  if (!res.url) return { text: res.message, info };
  const after = req.sub === 'upgrade'
    ? `${res.message.includes('free') ? '\nThe first month is free; you are charged after it unless you cancel with /plan manage.' : ''}` +
      '\nThe plan starts here once the payment method is confirmed (usually within a minute). Check with /plan.'
    : '\nThe link works for a short time. crewai does not open links itself.';
  return { text: `${intro}\n${res.url}${after}`, info, url: res.url };
}
