// Words about plans and limits, shared by both team services, the chat window and the `crewai` command.
import { FREE_PLAN, isPaid, memberLimit, PLAN_LIMITS, questionLimit, type Billing, type PlanInfo, type PlanName } from './types.js';

const PLAN_LABEL: Record<PlanName, string> = {
  free: 'Free', starter: 'Starter', pro: 'Pro', enterprise: 'Enterprise', team: 'Team', business: 'Business',
};

export function planLabel(b: { plan: PlanName; status: Billing['status'] } | null | undefined): string {
  return b && isPaid(b) ? PLAN_LABEL[b.plan] : 'Free';
}

export function seatsFullMessage(teamName: string, b: Billing | null | undefined): string {
  return b && isPaid(b)
    ? `${teamName} has ${b.seats} members, the most its ${PLAN_LABEL[b.plan]} plan allows. For bigger teams, ask about Enterprise.`
    : `${teamName} is on the Free plan, which has up to ${FREE_PLAN.members} members. A manager can upgrade with /plan upgrade ` +
      `(first month free, then Starter or Pro, up to ${PLAN_LIMITS.starter.members} members a team).`;
}

export function ownedTeamsMessage(owned: number, limit: number): string {
  return limit > 1
    ? `You already own ${owned} open teams, the most your plan allows. Close one you own (leaving a team you own closes it) to start another.`
    : `You already own ${owned === 1 ? 'an open team' : `${owned} open teams`}. Free and Starter let you own 1 team (you can still join any number of ` +
      `other people's teams). Close the one you own, or upgrade to Pro (${PLAN_LIMITS.pro.teams} teams) with /plan upgrade pro in it.`;
}

export function questionsUsedMessage(): string {
  return `Free teams can ask ${FREE_PLAN.questionsPerMonth} teammate questions a month (follow-ups count), and this team has used them. ` +
    'A manager can upgrade with /plan upgrade (first month free); the count starts again on the 1st (UTC).';
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The lines `/plan` and `crewai plan` show. */
export function planLines(teamName: string, p: PlanInfo, manager: boolean, myUid = ''): string[] {
  const b = p.billing;
  const a = p.account;
  const qLimit = questionLimit(b);
  const lines = [
    `${teamName} · ${planLabel(b)} plan`,
    `Members: ${p.members} of ${memberLimit(b)}`,
    `Teammate questions this month: ${p.questions}${qLimit === null ? ' (unlimited)' : ` of ${qLimit}`}`,
  ];
  if (b && isPaid(b)) {
    if (b.ownerUid && b.ownerUid !== myUid) lines.push('Paid for by another manager of this team.');
    if (b.provider === 'invoice' && b.currentPeriodEnd) lines.push(`Paid by invoice until ${day(b.currentPeriodEnd)}`);
    if (b.status === 'past_due') lines.push('The last payment failed. The provider is retrying; the plan owner can update the payment method with /plan manage.');
  } else if (b && !isPaid(b) && b.plan !== 'free') {
    lines.push(`The ${PLAN_LABEL[b.plan]} plan ended (${b.status.replace('_', ' ')}), so Free limits apply. Nothing was deleted.`);
  }
  if (a && isPaid(a)) {
    const here = b?.ownerUid === myUid && isPaid(b);
    lines.push(`Your plan: ${PLAN_LABEL[a.plan]}, ${a.teams.length} of ${a.teamsLimit} team${a.teamsLimit === 1 ? '' : 's'} used${here ? ' (including this one)' : ''}`);
    if (a.trialEnd && a.status === 'trialing') lines.push(`Free month until ${day(a.trialEnd)}${a.cancelAtPeriodEnd ? ', then it ends' : ', then it renews monthly'}`);
    else if (a.currentPeriodEnd) lines.push(`${a.cancelAtPeriodEnd ? 'Ends' : 'Renews'} on ${day(a.currentPeriodEnd)}${a.provider === 'invoice' ? ' · by invoice' : ''}`);
  } else if (a && a.plan) {
    lines.push(`Your ${PLAN_LABEL[a.plan]} plan ended. Start again with /plan upgrade.`);
  }
  if (!manager) {
    lines.push('Only managers can put a team on a plan.');
  } else if (a && isPaid(a)) {
    const here = b?.ownerUid === myUid && isPaid(b);
    const options = [
      !here && !isPaid(b) && a.teams.length < a.teamsLimit ? 'put this team on your plan: /plan add' : '',
      here ? 'take this team off: /plan remove' : '',
      a.provider === 'paddle' ? `switch plan: /plan change ${a.plan === 'pro' ? 'starter' : 'pro'}` : '',
      a.provider === 'paddle' ? 'invoices, payment method or cancelling: /plan manage' : '',
    ].filter(Boolean);
    if (options.length) lines.push(`You can ${options.join('; ')}.`);
  } else if (!isPaid(b)) {
    lines.push(
      `Upgrade: /plan upgrade starter (1 team) or /plan upgrade pro (${PLAN_LIMITS.pro.teams} teams), up to ${PLAN_LIMITS.starter.members} members a team ` +
      'and unlimited questions. The first month is free; you add a card or UPI at the start and can cancel before it ends.',
    );
  }
  return lines;
}
