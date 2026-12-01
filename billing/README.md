# RepoBridge billing service

A small Vercel Functions project that connects crewai to Paddle Billing (merchant of record). Setup steps for the
owner are in [../docs/payments-setup.md](../docs/payments-setup.md); the design is in
[../docs/payments-plan.md](../docs/payments-plan.md).

| Endpoint | Who calls it | Does |
|---|---|---|
| `POST /api/billing/checkout` `{ teamId, plan, seats, interval }` | crewai (`/plan upgrade`) | Checks the Firebase ID token and that the caller manages that open team, refuses a second subscription, creates a Paddle transaction with `custom_data: { teamId, uid }`, returns its checkout link |
| `POST /api/billing/portal` `{ teamId }` | crewai (`/plan manage`) | Customer portal link for invoices, payment method and cancelling |
| `POST /api/billing/seats` `{ teamId, seats }` | crewai (`/plan seats`) | Changes the subscription quantity, prorated now; never below the member count |
| `POST /api/billing/webhook/paddle` | Paddle | Verifies `Paddle-Signature` (HMAC-SHA256, 5-minute window), records the event id once, applies `subscription.*` events to `billing/{teamId}`, ignoring older events and never replacing an invoice plan |
| `GET /api/billing/health` | you | Says which settings are present, without values |

Plans come only from webhooks, prices only from the server's price ids. Card, UPI and bank details never reach this
service. Logs carry error codes only.

```powershell
npm install
npm test
npm run typecheck
```

Scripts (need `FIREBASE_SERVICE_ACCOUNT`, or `FIREBASE_PROJECT_ID` with the emulators):
- `node scripts/set-plan.mjs <teamId> <team|business|enterprise|free> <seats> <YYYY-MM-DD>` for invoice customers.
- `node scripts/backfill-member-counts.mjs [--dry-run]` once after deploying the 0.6.0 rules.
