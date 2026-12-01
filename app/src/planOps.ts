// `/plan` in the chat window and `crewai plan` on the command line: see the team's plan, or (managers) get a link to
// pay, manage billing or change seats. Links are shown, never opened, and nobody pays on anyone's behalf.
import type { PlanRequest } from './commands.js';
import { OpsError, type TeamView } from './ops.js';
import { planLines } from './plans.js';
import type { BillingAction, PlanInfo } from './types.js';

export interface PlanResult {
  text: string;
  info: PlanInfo;
  url?: string;
}

/** Shows the plan, or asks the billing service for a link or a seat change. */
export async function runPlan(view: Pick<TeamView, 'backend' | 'teamId' | 'me'>, teamName: string, req: PlanRequest): Promise<PlanResult> {
  const { backend, teamId, me } = view;
  const info = await backend.getPlan(teamId);
  const manager = me.role === 'manager';
  if (req.sub === 'show') return { text: planLines(teamName, info, manager).join('\n'), info };
  if (!manager) throw new OpsError('not-a-manager', 'Only a manager can change the plan. Type /plan to see it.');

  let action: BillingAction;
  let intro: string;
  if (req.sub === 'upgrade') {
    const plan = req.plan ?? 'team';
    const seats = req.seats ?? Math.max(info.members, 5);
    const interval = req.interval ?? 'month';
    action = { kind: 'upgrade', plan, seats, interval };
    intro = `${plan === 'team' ? 'Team' : 'Business'} plan for ${seats} seats, billed ${interval === 'year' ? 'yearly' : 'monthly'}. ` +
      'Open this link in your browser to see the price with tax and pay by card, UPI, PayPal or another local method:';
  } else if (req.sub === 'manage') {
    action = { kind: 'manage' };
    intro = 'Open this link to see invoices, change the payment method or cancel:';
  } else {
    action = { kind: 'seats', seats: req.seats };
    intro = '';
  }
  const res = await backend.billing(teamId, action);
  if (!res.url) return { text: res.message, info };
  const after = req.sub === 'upgrade'
    ? '\nThe plan changes here once the payment is confirmed (usually within a minute). Check with /plan.'
    : '\nThe link works for a short time. crewai does not open links itself.';
  return { text: `${intro}\n${res.url}${after}`, info, url: res.url };
}
