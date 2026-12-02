// @ts-check
// crewai 0.8.0 limits how many open teams a person owns (1, or up to 5 on Pro), counted at `owned/{uid}`. People
// who created teams before then have no count, so they could start one more. Run this once, right after deploying
// the 0.8.0 rules. Safe to run again. Add --dry-run to only report. Owners above their limit keep their teams; they
// just cannot start another until they close some.
import { getFirestore } from 'firebase-admin/firestore';
import { adminApp } from '../src/firestore.js';

const dry = process.argv.includes('--dry-run');
const db = getFirestore(adminApp());
/** @type {Map<string, number>} */
const open = new Map();
for (const team of (await db.collection('teams').get()).docs) {
  const owner = team.get('ownerUid');
  if (typeof owner !== 'string' || !owner) continue;
  open.set(owner, (open.get(owner) ?? 0) + ('closedAt' in team.data() ? 0 : 1));
}
let changed = 0;
for (const [uid, teams] of open) {
  const ref = db.doc(`owned/${uid}`);
  const now = (await ref.get()).get('teams');
  if (now === teams) continue;
  changed++;
  console.log(`${uid}: owned teams ${now ?? 'missing'} → ${teams}`);
  if (!dry) await ref.set({ teams, lastTeam: '' }, { merge: true });
}
console.log(`${changed} owner${changed === 1 ? '' : 's'} ${dry ? 'would change' : 'updated'}.`);
