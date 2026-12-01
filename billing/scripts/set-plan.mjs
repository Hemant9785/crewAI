// @ts-check
// Sets one team's Enterprise plan by hand, for customers who pay by invoice (enterprise, or Indian companies invoiced from our
// GSTIN). Needs FIREBASE_SERVICE_ACCOUNT (or FIREBASE_PROJECT_ID with the emulators).
//
//   node scripts/set-plan.mjs <teamId> <enterprise|free> <members> <YYYY-MM-DD end date>
//   node scripts/set-plan.mjs <teamId> --show
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { adminApp } from '../src/firestore.js';

const [teamId, plan, seatsArg, endArg] = process.argv.slice(2);
if (!teamId || !plan) {
  console.error('Usage: node scripts/set-plan.mjs <teamId> <enterprise|free> <members> <YYYY-MM-DD>\n       node scripts/set-plan.mjs <teamId> --show');
  process.exit(2);
}
const db = getFirestore(adminApp());
const team = await db.doc(`teams/${teamId}`).get();
if (!team.exists) {
  console.error(`No team ${teamId}.`);
  process.exit(1);
}
const ref = db.doc(`billing/${teamId}`);
if (plan === '--show') {
  const s = await ref.get();
  console.log(JSON.stringify({ team: team.get('name'), memberCount: team.get('memberCount') ?? null, billing: s.exists ? s.data() : null }, null, 2));
  process.exit(0);
}
if (plan === 'free') {
  await ref.delete();
  console.log(`${team.get('name')} is back on the Free plan.`);
  process.exit(0);
}
if (plan !== 'enterprise') {
  console.error('Plan is enterprise or free. Starter and Pro are bought in crewai with /plan upgrade.');
  process.exit(2);
}
const seats = Number(seatsArg);
const end = Date.parse(`${endArg}T23:59:59Z`);
if (!Number.isInteger(seats) || seats < 1 || seats > 100000 || !Number.isFinite(end)) {
  console.error('Give the member limit as a whole number and the end date as YYYY-MM-DD.');
  process.exit(2);
}
await ref.set({
  plan, status: 'active', seats, interval: 'year', currentPeriodEnd: end, cancelAtPeriodEnd: true,
  provider: 'invoice', ownerUid: '', customerId: '', subscriptionId: `invoice-${teamId}`, eventAt: Date.now(), updatedAt: FieldValue.serverTimestamp(),
});
console.log(`${team.get('name')}: ${plan}, up to ${seats} members, paid until ${endArg}. Run this again with a new date when they renew.`);
