# RepoBridge billing service

A small Vercel Functions project that connects crewai to Paddle Billing (merchant of record). Setup steps for the
owner are in [../docs/payments-setup.md](../docs/payments-setup.md); the design is in
[../docs/payments-plan.md](../docs/payments-plan.md).

A plan belongs to the manager who bought it (`accounts/{uid}`): Starter covers 1 team, Pro 5 teams, up to 10 members
each, monthly, with the first month free once per person. Each covered team gets `billing/{teamId}`, which the app
and the Firestore rules read.

| Endpoint | Who calls it | Does |
|---|---|---|
| `POST /api/billing/checkout` `{ teamId, plan }` | crewai (`/plan upgrade`) | Checks the Firebase ID token and that the caller manages that open team (10 members at most), refuses a second plan for the same person or a team already paid for, creates a Paddle transaction (free-month price unless they had one) with `custom_data: { uid, teamId, plan }`, returns its checkout link |
| `POST /api/billing/add` `{ teamId }` | crewai (`/plan add`) | Puts another team the caller manages on their plan, up to its team limit |
| `POST /api/billing/remove` `{ teamId }` | crewai (`/plan remove`) | Takes a team off the caller's plan (back to Free) |
| `POST /api/billing/change` `{ plan }` | crewai (`/plan change`) | Switches Starter ↔ Pro in Paddle (prorated; not billed during the free month); refuses Starter while more than 1 team is on the plan |
| `POST /api/billing/portal` | crewai (`/plan manage`) | Customer portal link for invoices, payment method and cancelling |
| `POST /api/billing/webhook/paddle` | Paddle | Verifies `Paddle-Signature` (HMAC-SHA256, 5-minute window), records the event id once, applies `subscription.*` events to `accounts/{uid}` and every covered `billing/{teamId}`, ignoring older events and never replacing an invoice plan |
| `GET /api/billing/health` | you | Says which settings are present, without values |

Plans come only from webhooks, prices only from the server's price ids. Card, UPI and bank details never reach this
service. Logs carry error codes only.

```powershell
npm install
npm test
npm run typecheck
```

Scripts (need `FIREBASE_SERVICE_ACCOUNT`, or `FIREBASE_PROJECT_ID` with the emulators):
- `node scripts/set-plan.mjs <teamId> <enterprise|free> <members> <YYYY-MM-DD>` for invoice customers.
- `node scripts/backfill-member-counts.mjs [--dry-run]` once after deploying the 0.6.0 rules.
