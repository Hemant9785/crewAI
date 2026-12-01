// @ts-check
// Teams created before crewai 0.6.0 have no memberCount, so seat limits would count them from zero. Run this once,
// right after deploying the 0.6.0 rules. Safe to run again. Add --dry-run to only report.
import { getFirestore } from 'firebase-admin/firestore';
import { adminApp } from '../src/firestore.js';

const dry = process.argv.includes('--dry-run');
const db = getFirestore(adminApp());
let changed = 0;
for (const team of (await db.collection('teams').get()).docs) {
  const count = (await team.ref.collection('members').count().get()).data().count;
  if (team.get('memberCount') === count) continue;
  changed++;
  console.log(`${team.id}: memberCount ${team.get('memberCount') ?? 'missing'} → ${count}`);
  if (!dry) await team.ref.update({ memberCount: count });
}
console.log(`${changed} team${changed === 1 ? '' : 's'} ${dry ? 'would change' : 'updated'}.`);
