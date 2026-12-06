// The plan limits are written in four places: this app (src/types.ts), the Firestore rules that enforce them, the
// billing service that sells them and the website that advertises them. This test fails when any of them differ.
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FREE_PLAN, PLAN_LIMITS, ownedTeamLimit, questionLimit, memberLimit, usageMonth } from './types.js';

const root = new URL('../../', import.meta.url);
const rules = readFileSync(new URL('app/firestore.rules', root), 'utf8');
// The website source is kept out of this repository, so CI checks it only where it is present (the owner's laptop).
const siteConfig = new URL('website/src/config.mjs', root);

describe('plan limits agree across the app, the rules, billing and the website', () => {
  it('billing sells the same plans with the same limits', async () => {
    const billingConfig = await import(new URL('billing/src/config.js', root).href);
    const billingService = await import(new URL('billing/src/service.js', root).href);
    expect(billingConfig.PLAN_LIMITS).toEqual(PLAN_LIMITS);
    expect(billingService.FREE).toEqual({ members: FREE_PLAN.members, questions: FREE_PLAN.questionsPerMonth });
  });

  it.skipIf(!existsSync(siteConfig))('the website advertises the same limits', async () => {
    const site = await import(siteConfig.href);
    for (const plan of ['starter', 'pro'] as const) {
      expect({ teams: site.BILLING.prices[plan].teams, members: site.BILLING.prices[plan].members }, plan).toEqual(PLAN_LIMITS[plan]);
    }
    expect(site.BILLING.free).toEqual({ members: FREE_PLAN.members, questions: FREE_PLAN.questionsPerMonth });
  });

  it('the rules enforce the same Free limits and owned-team allowance', () => {
    expect(rules).toMatch(new RegExp(`seatLimit\\(teamId\\) \\{ return paid\\(teamId\\) \\? get\\(billingPath\\(teamId\\)\\)\\.data\\.seats : ${FREE_PLAN.members}; \\}`));
    expect(rules).toMatch(new RegExp(`after\\.questions <= ${FREE_PLAN.questionsPerMonth}\\)`));
    // Owned teams: the plan's teamsLimit when paid and above one, otherwise one (ownedTeamLimit).
    expect(rules).toMatch(/data\.teamsLimit > 1\s*\? get\(accountPath\(uid\)\)\.data\.teamsLimit : 1;/);
    // Paid means the same statuses everywhere.
    expect(rules).toMatch(/status in \['active', 'trialing', 'past_due'\]/);
  });

  it('the app works the limits out the same way the rules do', () => {
    const account = (plan: 'starter' | 'pro', status: 'active' | 'trialing' | 'past_due' | 'paused' | 'canceled') =>
      ({ plan, status, teamsLimit: PLAN_LIMITS[plan].teams, membersPerTeam: PLAN_LIMITS[plan].members, teams: [], currentPeriodEnd: 0, cancelAtPeriodEnd: false, trialEnd: 0, provider: 'paddle' as const });
    expect(ownedTeamLimit(null)).toBe(1);
    expect(ownedTeamLimit(account('starter', 'active'))).toBe(1);
    expect(ownedTeamLimit(account('pro', 'trialing'))).toBe(5);
    expect(ownedTeamLimit(account('pro', 'past_due'))).toBe(5);
    expect(ownedTeamLimit(account('pro', 'canceled'))).toBe(1);
    expect(ownedTeamLimit(account('pro', 'paused'))).toBe(1);
    const billing = (status: 'active' | 'canceled') => ({ plan: 'pro' as const, status, seats: 10, interval: 'month' as const, currentPeriodEnd: 0, cancelAtPeriodEnd: false, provider: 'paddle' as const, ownerUid: 'u' });
    expect(memberLimit(null)).toBe(3);
    expect(memberLimit(billing('active'))).toBe(10);
    expect(memberLimit(billing('canceled'))).toBe(3);
    expect(questionLimit(null)).toBe(50);
    expect(questionLimit(billing('active'))).toBeNull();
    // The month key the rules compute (no zero padding, UTC).
    expect(usageMonth(Date.UTC(2026, 0, 31, 23, 59))).toBe('2026-1');
    expect(usageMonth(Date.UTC(2026, 11, 1))).toBe('2026-12');
  });
});
