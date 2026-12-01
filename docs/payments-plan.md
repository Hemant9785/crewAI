# Payments: implementation plan

Status: built 2026-12-01 (task 33), not deployed; owner steps in [payments-setup.md](payments-setup.md). Provider facts were checked on 2026-12-01 (sources at the end) and must be
confirmed with each provider before signing up; fees and eligibility change often.

Goal: anyone in India or anywhere else can pay for RepoBridge (the `crewai` app) by themselves, and enterprises can
buy through invoices, without us handling card data or filing sales tax in every country.

## 1. Decisions in one page

| Question | Recommendation |
|---|---|
| Main payment provider | **Paddle Billing as merchant of record (MoR)** for all self-serve sales, India and worldwide |
| Why Paddle | It is the legal seller, so it collects and files GST/VAT/US sales tax in 200+ markets, handles chargebacks and fraud, and pays us out. Since June 2026 it accepts **UPI for domestic INR payments, including UPI Autopay subscriptions** (up to ₹15,000 per renewal), plus cards, PayPal, Apple/Google Pay elsewhere |
| Second rail (later) | **Razorpay Subscriptions** for Indian customers when Indian volume justifies lower fees, or when Indian companies need a GST invoice from us for input tax credit |
| Enterprise | **Invoice + bank transfer** (NEFT/RTGS in India, SWIFT abroad) on annual contracts; self-hosted customers get a signed licence file |
| Not now | **Stripe**: invite-only for new Indian businesses. **Lemon Squeezy**: reported closed to new sign-ups (Nov 2026). Dodo Payments and Polar are fallbacks if Paddle does not approve us |
| Where billing logic runs | A small **serverless billing service** (Vercel Functions in the website project) that verifies webhooks and writes each team's plan to Firestore with the Firebase Admin SDK |
| What the app trusts | Only `billing/{teamId}` written by that service. Clients can read it, never write it |

## 2. Plans to sell

A starting point to adjust after the first customers:

| Plan | Price idea | What it includes | How it is bought |
|---|---|---|---|
| **Free** | ₹0 / $0 | 1 team, up to 3 members, 50 teammate questions a month, follow-ups, tasks, reviews | No payment |
| **Team** | per member per month, for example ₹399 / $8, or yearly with 2 months free | Unlimited members and questions, several teams, answer history, priority support by email | Self-serve checkout (Paddle) |
| **Business** | per member per month, for example ₹799 / $16 | Team + SSO, audit log export, admin policies, review-before-send | Self-serve or invoice |
| **Enterprise (self-hosted)** | annual contract | Self-hosted server on the company network, SSO, audit, support SLA, security review help | Sales, invoice, licence file |

Paddle supports separate prices per currency, so India can see INR prices and everyone else USD (or EUR/GBP).
Prices include or exclude tax per market as Paddle's tax settings decide.

## 3. How money and data flow

```
 crewai (CLI/window)            website (Vercel)                    Paddle                 Firebase
 ────────────────────          ─────────────────────               ───────                ─────────
 /plan upgrade ─────────────►  POST /api/billing/checkout
   (Firebase ID token)           verify token, check manager role ──────────────────────► read team, member
                                 create checkout (custom_data:      ─► transaction
                                   teamId, uid, plan, seats)
 ◄── checkout link ────────────
 person opens link (asks first) ─────────────────────────────────►  hosted checkout
                                                                    (cards, UPI, PayPal…)
                                 POST /api/billing/webhook  ◄──────  subscription.* events
                                   verify signature, de-duplicate
                                   write billing/{teamId} ──────────────────────────────► Firestore (admin)
 window updates (subscription to billing/{teamId}) ◄───────────────────────────────────────────────┘
 /plan manage ──────────────►  POST /api/billing/portal ──────────►  customer portal link
                                                                    (invoices, card, cancel)
```

Card numbers, UPI handles and bank details never touch our code: checkout and the customer portal are hosted by Paddle
(no PCI scope beyond the simplest self-assessment).

## 4. Components to build

### 4.1 Billing service (new, `website/api/billing/`)

Vercel Functions (Node runtime) in the existing Vercel project. Firebase Cloud Functions would also work but need the
Blaze plan on `crewai-team-chat`.

| Endpoint | Does |
|---|---|
| `POST /api/billing/checkout` | Body: `{ teamId, plan, seats, interval }`, header `Authorization: Bearer <Firebase ID token>`. Verifies the token with the Admin SDK, checks the caller is a **manager** of an open team, creates a Paddle transaction with `custom_data: { teamId, uid }`, returns the checkout URL. Rate-limited per uid |
| `POST /api/billing/webhook/paddle` | Verifies the `Paddle-Signature` HMAC with the webhook secret and a 5-minute timestamp window; stores the event id in `billingEvents/{eventId}` (idempotency: ignore repeats); handles `subscription.created`, `subscription.updated`, `subscription.canceled`, `subscription.past_due`, `transaction.completed`, `transaction.payment_failed`, `adjustment.created` (refunds); writes `billing/{teamId}` |
| `POST /api/billing/portal` | Manager only; returns a Paddle customer-portal session link for invoices, payment method and cancellation |
| `POST /api/billing/webhook/razorpay` | Later (section 6) |
| `GET /api/billing/health` | For monitoring |

Secrets in Vercel environment variables only: Paddle API key, webhook secret, Firebase service-account JSON. Separate
sandbox and production values. Never in the repository, the app binary or logs.

### 4.2 Firestore data and rules

```
billing/{teamId}
  plan: 'free' | 'team' | 'business' | 'enterprise'
  status: 'active' | 'trialing' | 'past_due' | 'paused' | 'canceled'
  seats: number              // paid seats
  interval: 'month' | 'year'
  currentPeriodEnd: timestamp
  cancelAtPeriodEnd: bool
  provider: 'paddle' | 'razorpay' | 'invoice'
  customerId, subscriptionId: string   // provider ids, no personal data
  updatedAt: timestamp

billingEvents/{eventId}      // provider event ids already applied (no payloads)
usage/{teamId}/months/{yyyymm}   // questionsAsked counter, for the Free limit
```

Rules:
- `billing/{teamId}`: `allow read: if isMember(teamId)`; **no client writes** (only the Admin SDK, which bypasses rules).
- `billingEvents`: no client access.
- Seat limit enforced at join: keep `memberCount` on the team document, updated in the same batch as a join or leave
  (rules check it moves by exactly one), and refuse a join when `memberCount >= seats` for a paid plan or `>= 3` on Free.
- Free question limit: the `usage` counter is incremented in the same batch as `createRequest`; rules refuse a new
  question above the monthly limit on Free. Follow-ups count as questions.

Downgrade and failure behaviour, stated in the terms:
- `past_due`: keep working for 7 days (Paddle retries the payment), show a notice to managers.
- `canceled` at period end, or `past_due` after 7 days: fall back to Free limits. Nothing is deleted; existing members stay
  but new joins and questions above Free limits are refused until the plan is renewed.

### 4.3 App changes (`app/`)

Following the repository's rules (Backend interface, both backends, contract tests, rules):
- `Backend.subscribeBilling(teamId, cb)` in `backend.ts`, `memoryBackend.ts`, `firebaseBackend.ts`; contract tests for
  reading, the seat limit at join, the Free question limit, and that a client cannot write `billing/*`.
- Engine: plan in state; clear messages when a limit is reached ("Free teams have 3 members. A manager can upgrade with
  /plan upgrade").
- Chat: `/plan` shows plan, seats, renewal date and limits; `/plan upgrade` (managers) gets a checkout link and shows it
  with "press Enter to open in your browser" (links are never opened without asking); `/plan manage` gets the portal
  link. Header shows the plan for managers.
- CLI: `crewai plan [--json]`, `crewai plan upgrade --plan team --seats 10 [--yearly]`, `crewai plan manage`; skill
  updated so an agent can say "upgrade us to Team for 10 people" and show the link (never pay on the user's behalf).
- `crewai doctor` reports the plan.

### 4.4 Website (`website/`)

- `/pricing` page: plan cards, INR prices for visitors in India (by IP country from Vercel's geo header, with a manual
  currency switch), USD elsewhere, FAQ (tax, refunds, cancellation, UPI Autopay limit).
- `/checkout/success` and `/checkout/cancelled` pages; the app picks up the new plan through Firestore.
- Required by payment providers before approval: **Terms of Service, Privacy Policy for the product (not only the
  website), Refund and Cancellation Policy, Pricing, Contact page with business address**.
- A **custom domain** (for example `repobridge.in` or `.com`) before applying: providers review the live site and a
  `vercel.app` address can be refused.

## 5. India specifics

- **UPI Autopay / e-mandates:** under RBI's e-mandate rules, recurring debits up to ₹15,000 run without a fresh OTP
  after the mandate is set up; above that the customer authenticates each time, and customers are notified at least
  24 hours before each debit (the provider does this). Paddle's limit for UPI subscription renewals is ₹15,000, so
  large Indian team plans should be **yearly by card or invoice**, or split.
- **GST with Paddle (MoR):** Paddle is the seller to customers and handles their tax. We sell to Paddle, which is
  outside India, so our supply is an **export of services**: zero-rated under a **Letter of Undertaking (LUT)**, filed
  every financial year. Keep the bank's **FIRA/e-FIRC** for each payout. Confirm with a chartered accountant.
- **Indian B2B customers** may need a tax invoice naming their GSTIN to claim input credit. Check whether Paddle's
  invoices meet this; if not, sell to them through Razorpay or by invoice from our own GSTIN.
- **GST registration:** needed for LUT and for selling directly (Razorpay route); 18% GST applies to domestic SaaS sales
  we make ourselves.

## 6. Razorpay rail (phase 2, optional)

When to add: Indian revenue is large enough that Razorpay's lower domestic fees matter, or Indian enterprises need GST
invoices from us.
- Razorpay Subscriptions (Plans + Subscriptions APIs) with UPI Autopay, cards and e-mandate; Checkout.js with a
  `subscription_id` created server-side by `POST /api/billing/checkout` when the buyer is in India.
- Webhook `POST /api/billing/webhook/razorpay`: verify `X-Razorpay-Signature` (HMAC-SHA256 of the raw body); handle
  `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`,
  `subscription.cancelled`, `payment.failed`; same `billing/{teamId}` document with `provider: 'razorpay'`.
- We become the seller: issue GST invoices (Razorpay Invoices or an accounting tool), file GST returns, handle refunds.
- International cards via Razorpay need separate activation and settle in INR; keep international on Paddle.

## 7. Enterprise purchasing

- Quote → order form → invoice (from our GSTIN) → payment by NEFT/RTGS or SWIFT. For foreign wires, a receiving account
  that issues e-FIRA automatically (for example Skydo, Razorpay's international receivables, or a bank) keeps FEMA paperwork simple.
- Self-hosted licence: a JSON licence `{ org, seats, plan, features, notAfter }` signed with our Ed25519 private key
  (kept offline). The self-hosted server verifies it with the public key built into the binary. **No phone-home**, which
  enterprises expect; renewal is a new file. Grace period of 30 days after expiry, then read-only admin warnings, not data loss.
- Procurement pack: security page, data-flow diagram, DPA, sub-processor list (Google Firebase, Paddle, Vercel),
  W-8BEN-E or tax residency certificate for foreign buyers, PAN/GSTIN for Indian buyers.

## 8. Security and correctness

- Never trust the client for plan or price: prices come from Paddle price ids on the server; plan comes only from webhooks.
- Verify every webhook signature on the **raw** body; reject old timestamps; de-duplicate by event id; handle events out
  of order by comparing the provider's `occurred_at` / subscription version before writing.
- Bind checkout to a team only through server-side `custom_data` set after verifying the caller's Firebase ID token and
  manager role.
- Store no card, UPI or bank details; store provider ids only. Billing emails stay in Paddle.
- Log billing events without personal data; alert on webhook failures and signature mismatches.
- A nightly reconciliation job compares active Paddle subscriptions with `billing/*` and reports differences.

## 9. Implementation steps

| # | Step | Owner | Size |
|---|---|---|---|
| 0 | Business setup: legal entity (or check Paddle's individual-seller terms), PAN, current account, GST registration and LUT, chartered accountant | Owner | 1–4 weeks, outside code |
| 1 | Custom domain; Terms, Privacy (product), Refund/Cancellation, Contact pages; pricing decision | Owner + website | 2–3 days |
| 2 | Apply to Paddle (sandbox first, then production review of the live site) | Owner | days to weeks |
| 3 | Billing service: checkout, webhook, portal, Firebase Admin, idempotency, tests with Paddle sandbox and webhook simulator | Code | 4–5 days |
| 4 | Firestore: `billing`, `billingEvents`, `usage`, `memberCount`; rules; emulator tests; both backends; contract tests | Code | 3–4 days |
| 5 | App: `/plan`, `crewai plan`, limits and messages, header, doctor, skill update | Code | 3–4 days |
| 6 | Website: `/pricing` with INR/USD, success and cancel pages, checkout links from the app | Code | 2–3 days |
| 7 | End-to-end in sandbox: Free → Team → seat change → failed payment → cancel → renew; India UPI Autopay test; refund | Code | 2 days |
| 8 | Deploy rules first, then billing service, then app release; switch Paddle to production | Owner + code | 1 day |
| 9 | Later: Razorpay rail, enterprise licences, reconciliation job, accounting export | Code | 1–2 weeks |

Total code work for the Paddle launch: about **3 weeks** for one engineer once Paddle approval and the business
paperwork are in place.

## 10. Open questions for the owner

- Is there a registered business (proprietorship, LLP or private limited) and a GSTIN yet?
- Which domain will the product use (needed before provider review)?
- Prices: per member per month as above, or flat team prices?
- Free plan limits: 3 members and 50 questions a month?
- Should Indian enterprise customers be invoiced from our GSTIN from day one?

## Sources (checked 2026-12-01)

- Stripe in India is invite-only: https://support.stripe.com/questions/how-can-i-open-a-stripe-account-in-india
- Paddle UPI for domestic INR and UPI Autopay: https://developer.paddle.com/changelog/2026/upi-autopay/ ,
  https://developer.paddle.com/concepts/payment-methods/upi , https://www.paddle.com/billing/india
- Razorpay recurring and international subscriptions: https://razorpay.com/blog/international-subscriptions-india/ ,
  https://razorpay.com/blog/cheapest-payment-gateway-for-recurring-billing-e-nach-upi-autopay-and-subscription/
- MoR comparisons (vendor-written; verify): https://founderpayouts.com/guides/paddle-alternatives/ ,
  https://tiun.io/blog/best-merchant-of-record-saas , https://www.buildmvpfast.com/blog/lemon-squeezy-vs-polar-paddle-merchant-of-record-2026
- RBI e-mandate limits: https://upstox.com/learning-center/personal-finance/rbi-s-new-e-mandate-rules/article-1569/ ,
  https://www.business-standard.com/article/finance/new-e-mandate-guidelines-rbi-enhances-limit-for-e-mandates-on-credit-debit-cards-to-rs-15-000-122060800417_1.html
- GST on SaaS exports and LUT: https://tallysolutions.com/gst/gst-software-saas-exports-international-clients/ ,
  https://razorpay.com/blog/lut-in-gst/
