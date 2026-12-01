// Words about plans and limits, shared by both team services, the chat window and the `crewai` command.
import { FREE_PLAN, isPaid, memberLimit, questionLimit, type Billing, type PlanInfo } from './types.js';

const PLAN_LABEL: Record<Billing['plan'], string> = { free: 'Free', team: 'Team', business: 'Business', enterprise: 'Enterprise' };

export function planLabel(b: Billing | null | undefined): string {
  return b && isPaid(b) ? PLAN_LABEL[b.plan] : 'Free';
}

export function seatsFullMessage(teamName: string, b: Billing | null | undefined): string {
  return b && isPaid(b)
    ? `All ${b.seats} paid seats of ${teamName} are taken. A manager can add seats with /plan seats <number>.`
    : `${teamName} is on the Free plan, which has up to ${FREE_PLAN.members} members. A manager can upgrade with /plan upgrade.`;
}

export function questionsUsedMessage(): string {
  return `Free teams can ask ${FREE_PLAN.questionsPerMonth} teammate questions a month (follow-ups count), and this team has used them. ` +
    'A manager can upgrade with /plan upgrade; the count starts again on the 1st (UTC).';
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The lines `/plan` and `crewai plan` show. */
export function planLines(teamName: string, p: PlanInfo, manager: boolean): string[] {
  const b = p.billing;
  const qLimit = questionLimit(b);
  const lines = [
    `${teamName} · ${planLabel(b)} plan`,
    `Members: ${p.members} of ${memberLimit(b)}${isPaid(b) ? ' paid seats' : ''}`,
    `Teammate questions this month: ${p.questions}${qLimit === null ? ' (unlimited)' : ` of ${qLimit}`}`,
  ];
  if (b && isPaid(b)) {
    const billed = b.interval === 'year' ? 'yearly' : b.interval === 'month' ? 'monthly' : '';
    const via = b.provider === 'invoice' ? 'by invoice' : billed ? `billed ${billed}` : '';
    if (b.currentPeriodEnd) lines.push(`${b.cancelAtPeriodEnd ? 'Ends' : 'Renews'} on ${day(b.currentPeriodEnd)}${via ? ` · ${via}` : ''}`);
    if (b.status === 'past_due') lines.push('The last payment failed. The provider is retrying; a manager can update the payment method with /plan manage.');
  } else if (b && !isPaid(b) && b.plan !== 'free') {
    lines.push(`The ${PLAN_LABEL[b.plan]} plan ended (${b.status.replace('_', ' ')}), so Free limits apply. Nothing was deleted.`);
  }
  if (manager) {
    lines.push(isPaid(b)
      ? b?.provider === 'invoice'
        ? 'This plan is paid by invoice. To change it, write to the contact address on the website.'
        : 'Change seats: /plan seats <number>. Invoices, payment method or cancelling: /plan manage.'
      : 'Upgrade: /plan upgrade [team|business] [seats] [yearly]. You get a link to pay by card, UPI or PayPal.');
  } else {
    lines.push('Only managers can change the plan.');
  }
  return lines;
}
