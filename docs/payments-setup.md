# Payments: what the owner does to start getting paid

> **Plans changed on 2026-12-02 (task 37).** Plans are bought by a manager, not per member: **Starter** ₹99 / $2 a
> month (1 team) and **Pro** ₹399 / $5 a month (5 teams), up to 10 members a team, unlimited questions, the first
> month free with a card or UPI taken at the start (once per person); Free stays at 3 members and 50 questions a
> month per team; Enterprise by invoice. Billing service settings: `PADDLE_PRICE_STARTER`, `PADDLE_PRICE_STARTER_NOTRIAL`,
> `PADDLE_PRICE_PRO`, `PADDLE_PRICE_PRO_NOTRIAL`. Commands: `/plan upgrade [starter|pro]`, `/plan add`, `/plan remove`,
> `/plan change <starter|pro>`, `/plan manage`. Where the steps below mention Team/Business, seats or yearly prices,
> read them with this in mind.

Status 2026-12-01: the code is ready and tested locally (see "What is built"). Nothing is deployed and no Paddle
account exists yet. Follow the steps in order; each says where the value you get goes. Never paste a secret key into
the repository, a chat, a task or a commit.

## What is built

| Part | Where | What it does |
|---|---|---|
| Billing service | `billing/` (its own Vercel project) | `POST /api/billing/checkout`, `/portal`, `/seats` for managers (checked with their Firebase sign-in); `POST /api/billing/webhook/paddle` verifies Paddle's signature, ignores repeats and out-of-order events, and writes `billing/{teamId}`; `GET /api/billing/health` |
| Plan limits | `app/firestore.rules`, both backends | Free: 3 members, 50 teammate questions a month (follow-ups count). Paid: seats you bought, unlimited questions. A failed renewal keeps working while Paddle retries; a cancelled plan falls back to Free without deleting anything |
| App | `/plan` in the chat, `crewai plan` | Shows plan, members, questions this month and renewal date. Managers: `/plan upgrade [team\|business] [seats] [yearly]` shows a checkout link, `/plan seats <n>`, `/plan manage` (invoices, payment method, cancel). Links are shown, never opened |
| Website | `website/` (separate repository) | `/pricing` (₹ for India, $ elsewhere), `/pay` (the Paddle checkout page), `/checkout/success`, `/terms`, `/refunds`, product section in `/privacy`; Pricing, Terms and Refunds in the footer |
| Invoice customers | `billing/scripts/set-plan.mjs` | Sets a plan by hand for enterprise or invoice customers |

## Step 1. Business basics (outside code)

1. Decide who sells: a sole proprietorship, LLP or private limited company. Paddle needs the seller's legal name,
   address, identity documents and a bank account for payouts.
2. PAN, a current account in the business name, and (recommended) GST registration so you can file a **Letter of
   Undertaking (LUT)** each financial year. With Paddle as merchant of record, your sale to Paddle is an export of
   services: zero-rated under LUT, and you keep the bank's e-FIRA for each payout. Confirm with a chartered accountant.
3. Decide the prices. The website shows ₹399 / $8 (Team) and ₹799 / $16 (Business) per member per month, yearly =
   10 months. Change them in `website/src/config.mjs` (`BILLING.prices`) if you choose different ones; they must match
   step 4.

## Step 2. Domain and website (needed before Paddle reviews you)

1. Buy a domain (for example `repobridge.com` or `.in`) and add it to the website's Vercel project
   (Vercel → website project → Settings → Domains).
2. In `website/src/config.mjs`:
   - `SITE.url` → `https://your-domain`
   - `COMPANY.legalName` and `COMPANY.address` → your registered business name and address (the build prints a
     note while they are empty)
3. Have the drafts at `/terms`, `/refunds` and `/privacy` read by a lawyer or accountant. The refund policy offers a
   full refund within 14 days of any payment; change it in `website/src/billing.mjs` if you want something else.
   Then set `BILLING.legalDraft = false`.
4. Build and deploy the website: `cd website`, `npm run build`, then deploy as before.

## Step 3. Paddle sandbox account

1. Sign up at **sandbox-vendors.paddle.com** (the sandbox is free and needs no approval).
2. Checkout → Checkout settings: set the **default payment link** to `https://your-domain/pay`. Add your domain to the
   approved domains if asked.

## Step 4. Products and prices in Paddle

Catalog → Products → New product, twice:

| Product | Prices to add | Notes |
|---|---|---|
| RepoBridge Team | monthly $8, yearly $80 | Add a price override for **India: ₹399** monthly, **₹3,990** yearly. Quantity min 1, max 1000 |
| RepoBridge Business | monthly $16, yearly $160 | India override ₹799 / ₹7,990 |

Tax category: "Standard digital goods" / SaaS. Copy each price id (`pri_…`).

## Step 5. Keys from Paddle

Developer tools:
1. **Authentication → API keys**: create a server-side key with permission to write transactions, read customers,
   create customer portal sessions and update subscriptions. → Vercel variable `PADDLE_API_KEY` (step 7).
2. **Authentication → Client-side tokens**: create one (`test_…`). This one is public. →
   `website/src/config.mjs` `BILLING.paddleClientToken`.
3. **Notifications → New destination**: URL `https://<billing-service-address>/api/billing/webhook/paddle`
   (you get the address in step 7; come back here), events: all `subscription.*` events. Copy the **secret key** →
   Vercel variable `PADDLE_WEBHOOK_SECRET`.

## Step 6. Firebase service account

Firebase console → project `crewai-team-chat` → Project settings → Service accounts → Generate new private key.
It downloads a JSON file. Treat it like a password: do not put it in the repository or send it anywhere. Its whole
content (one line) becomes the Vercel variable `FIREBASE_SERVICE_ACCOUNT`. Delete the downloaded file afterwards.

## Step 7. Deploy the billing service

```powershell
cd billing
npm install
npm test
npx vercel link
```

Create a **new** Vercel project when asked (for example `repobridge-billing`). Then in Vercel → that project →
Settings → Environment Variables, add the variables from `billing/.env.example`:

| Variable | Value |
|---|---|
| `PADDLE_ENV` | `sandbox` |
| `PADDLE_API_KEY` | step 5.1 |
| `PADDLE_WEBHOOK_SECRET` | step 5.3 |
| `PADDLE_PRICE_TEAM_MONTH`, `PADDLE_PRICE_TEAM_YEAR`, `PADDLE_PRICE_BUSINESS_MONTH`, `PADDLE_PRICE_BUSINESS_YEAR` | step 4 |
| `FIREBASE_SERVICE_ACCOUNT` | step 6 |

```powershell
npx vercel --prod
```

Open `https://<billing-address>/api/billing/health`. It should say `"paddleKey": true`, `"webhookSecret": true`,
`"firebase": true` and list the four prices. Optionally give it a subdomain such as `billing.your-domain`. Put this
address in the Paddle notification destination (step 5.3).

## Step 8. Rules, member counts and the app release (together)

The new rules count members and questions, so **crewai 0.5.0 and older can no longer join, leave or ask questions
once they are deployed**. Do these in one sitting and tell the team to run `crewai --update` right after.

1. GitHub → repository → Settings → Secrets and variables → Actions → Variables: add `CREWAI_BILLING_URL` =
   your billing address (https). The release build embeds it.
2. Deploy the rules: `cd app`, `npm run deploy:rules`.
3. Give existing teams their member counts (needs the same service-account JSON in the environment, only for this
   command):

   ```powershell
   cd billing
   $env:FIREBASE_SERVICE_ACCOUNT = Get-Content -Raw "C:\path\to\service-account.json"
   node scripts/backfill-member-counts.mjs --dry-run
   ```

   ```powershell
   node scripts/backfill-member-counts.mjs
   ```

   ```powershell
   Remove-Item Env:FIREBASE_SERVICE_ACCOUNT
   ```
4. Release crewai 0.6.0 (version bump, tag, release workflow), as with earlier releases.

## Step 9. Test everything in the sandbox

With a manager account in a test team:
1. `/plan` → Free, members, questions.
2. `/plan upgrade team 5` → open the link → pay with a Paddle sandbox test card (for example 4242 4242 4242 4242,
   any future date, CVC 100) → `/plan` shows Team, 5 seats, within about a minute.
3. Invite people beyond 3; ask more than 50 questions in a month (or check that the limit message is gone).
4. `/plan seats 7`, then `/plan` shows 7 after Paddle's webhook.
5. `/plan manage` → cancel in the portal → `/plan` says it ends on the renewal date.
6. In Paddle → Notifications, check the deliveries to your destination succeeded (200). Use Paddle's webhook
   simulator for `subscription.past_due` and `subscription.canceled`.
7. Check Vercel → billing project → Logs: lines say only codes such as `billing webhook refused: bad-signature`,
   never tokens or customer data.

## Step 10. Go live

1. Apply for the live account at **vendors.paddle.com** with the live website. Paddle reviews the domain, pricing,
   terms, refund policy and your identity; it can take days to weeks. Add your payout bank account.
2. In the live account, repeat steps 3 to 5 (live price ids are different). Create the live notification destination.
3. Vercel billing project: set `PADDLE_ENV=production` and the live `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET` and
   price ids. Redeploy.
4. Website: `BILLING.paddleEnv = 'production'`, the live client-side token (`live_…`). Rebuild and deploy.
5. Make one real small payment yourself, then refund it from Paddle.

## Invoice and enterprise customers

After they pay your invoice (bank transfer):

```powershell
node scripts/set-plan.mjs <teamId> enterprise 50 2027-12-31
```

`--show` prints a team's plan; `free` removes a hand-set plan. The team id is shown by `crewai status --json`.
Checkout events never overwrite a plan set this way.

## What is not built yet

- Razorpay as a second Indian payment rail, signed licence files for self-hosted installs, the nightly
  reconciliation job and an accounting export (plan sections 6, 7, 8).
- Business plan extras (SSO, audit export, admin policies) are listed as "as they ship".
- `crewai doctor` does not show the plan yet; `crewai plan` does.
