# Enterprise deployment: cloud, dedicated cloud, or on the company network

Status: plan and feasibility check, 2026-12-01. Nothing here is built yet.

Owner request: enterprises worry about data. Offer a choice of running crewai (marketed as RepoBridge) through the
cloud or inside the company's own network (LAN), and list the concerns an enterprise buyer will raise before
buying.

## 1. What leaves a laptop today

Every network connection the app makes, from the code:

| Connection | What is sent | Where | Code |
|---|---|---|---|
| Team service | Names, roles, presence, tasks, broadcasts, questions, **answers**, private threads, PR links | Firebase in our Google Cloud project `crewai-team-chat` (Firestore in asia-south1, Firebase Auth) | `src/firebaseBackend.ts` |
| Coding agent | The question plus **whatever repository content the agent reads** to answer it | The agent's model provider (OpenAI for Codex, Anthropic for Claude Code, or whatever the CLI is configured to use) | `src/agents.ts` runs `codex exec` / `claude -p`; the CLIs call their APIs |
| Updater, installers | Version checks; binary downloads | GitHub (`api.github.com`, `github.com`, `raw.githubusercontent.com`) | `src/update.ts`, `tools/install-crewai.*` |
| Links | Nothing, unless the person presses ctrl+o | The person's browser | `src/openUrl.ts` |

Two facts an enterprise security reviewer will find within an hour, and which our marketing must not contradict:

1. **Repository content does leave the laptop, to the model provider.** The coding agent sends the files it reads
   to OpenAI or Anthropic, as it does whenever the developer uses it. RepoBridge does not add that flow, but it
   triggers it on a teammate's behalf. "Your code never leaves the laptop" is true for teammates and for our team
   service; it is not true for the model provider. The website currently says "Their code never leaves their
   machine" and must be corrected (section 6).
2. **Answers can contain code.** An answer is free text written by the agent and can quote functions,
   configuration or SQL. It is stored in the team service. "Bounded answer" limits size and intent, not content.

## 2. Deployment options

| Option | Team data lives in | Internet needed for the team service | Vendor (us) can read team data | Effort | Verdict |
|---|---|---|---|---|---|
| **A. Hosted cloud** (today) | Our Firebase project | Yes | Yes (operator access) | None | Keep for small teams and trials |
| **B. Dedicated cloud** (customer's own Firebase/GCP project) | Customer's Google Cloud org, region of their choice | Yes, to Google only | No | Small (days) | Offer now |
| **C. Self-hosted server on the company network** (LAN, VPN, private cloud, air-gapped) | A crewai server the customer runs | No | No | Medium (weeks) | **Build: this is the enterprise answer** |
| **D. Peer-to-peer LAN, no server** | Spread across laptops | No | No | Large, fragile | Do not build |
| **E. End-to-end encrypted cloud** | Our or the customer's cloud, as ciphertext | Yes | No (content), yes (metadata) | Large | Later, if hosted demand needs it |

"Via LAN" from the owner's request maps to **option C**: laptops talk to a server inside the company network,
over the office LAN or the company VPN. Option D is what "LAN" can sound like, but it does not survive contact
with corporate networks (below).

### A. Hosted cloud (current)

Works today. Concerns: our operator access, our region (asia-south1), our sub-processors (Google), no SSO, no audit
log, no data processing agreement yet.

### B. Dedicated cloud: the customer's own Firebase project

**Feasible today with small additions.** The app already reads the Firebase project from environment variables
or `~/.crewai/.env` before the value embedded in the binary (`src/firebaseConfig.ts`), and the rules and indexes
deploy with one command (`npm run deploy:rules -- --project <id>`).

To make it a product:
- an **organisation policy file** (for example `%ProgramData%\crewai\policy.json`, `/etc/crewai/policy.json`)
  pushed by IT through MDM or group policy, which pins the service and stops people creating teams on the public
  cloud;
- a setup script for the customer's admin (create project, enable Email/Password, choose a Firestore region,
  deploy rules and indexes);
- Google Workspace or SAML sign-in through Google Identity Platform (needs work in `firebaseBackend.ts`);
- docs: region choice, who at the customer can read data (their own GCP IAM), costs land on their bill.

Limits: still Google Cloud and still internet; Firestore security rules are the only access control layer.

### C. Self-hosted server on the company network (recommended)

**Feasible, and the codebase is well placed for it:**

- The app reaches the team service only through the `Backend` interface (`src/backend.ts`: 26 methods, 7 of them
  live subscriptions). A new `RemoteBackend` slots in without touching the engine or UI.
- `src/memoryBackend.ts` (`MemoryStore`) already implements the whole team service for many users at once, with
  the same permission checks as the Firestore rules (15 permission-denied paths). It is the natural core of a
  server: add persistence and a network layer.
- The shared contract tests (`src/testing/contract.ts`, `threadContract.ts`) run against any backend, so the server
  is held to exactly the behaviour of Firebase plus its rules (323 lines, 50 rules and helpers).
- The updater already supports a private mirror (`CREWAI_BASE_URL` with `CREWAI_VERSION` in `src/update.ts`).

Shape:

```
laptops (crewai)  ──WSS/TLS──►  crewai-server  ──►  SQLite (small) or PostgreSQL (large)
   RemoteBackend                 MemoryStore core      audit log, retention jobs
                                 auth: invite codes + device keys, or company SSO (OIDC)
```

| Piece | Notes |
|---|---|
| `crewai-server` | Node service, same codebase. One binary for Windows and Linux, a Docker image, a Helm chart later. |
| Transport | HTTPS plus WebSocket for the 7 live subscriptions; reconnect with resume. Works over LAN and VPN, through corporate proxies that allow WebSockets. |
| Storage | SQLite for a team or office (one file, easy backup); PostgreSQL for a company. Server timestamps replace Firestore's. |
| Identity | v1: invite codes plus a per-device key pair (stronger than today's random password). v2: company SSO with OpenID Connect device-code sign-in (Entra ID, Okta, Google Workspace), then SCIM so leavers lose access automatically. |
| TLS | The company's internal certificate authority. The bundled Node runtime needs to trust the OS store (Node 24's `--use-system-ca` or `NODE_EXTRA_CA_CERTS`; to verify in the standalone build). |
| Discovery | IT sets the server address in the policy file. Optional mDNS discovery on a single office LAN is a convenience only. |
| Client choice | `crewai connect cloud` / `crewai connect https://crewai.corp.example`; shown in the header and `doctor`. A policy can lock it (LAN only), in which case the app refuses to talk to the public service. |
| Updates | Internal mirror via `CREWAI_BASE_URL`, or updates disabled by policy so IT ships versions through its own tools. |

What self-hosting does **not** solve: the model provider flow (section 1). For "nothing leaves our network" the
agent must also stay inside: Claude Code routed through the company's own AWS Bedrock or Google Vertex account,
Codex through Azure OpenAI or the company's API gateway, or a local model. Codex CLI documents a local-model mode
(`--oss`, for example through Ollama); that and any other local agent need adding to `src/agents.ts` and testing.
These still need checking against each tool's current documentation.

Rough effort for one experienced engineer (estimates, not commitments):

| Milestone | Contents | Estimate |
|---|---|---|
| C1. LAN MVP | Server core from MemoryStore, SQLite, WebSocket transport, `RemoteBackend`, invite codes + device keys, TLS, contract tests against it, Docker image, `crewai connect` | 3–4 weeks |
| C2. Enterprise controls | OIDC sign-in, audit log with export (JSON lines/syslog for SIEM), admin policies (section 4), retention and deletion, policy file | 4–6 weeks |
| C3. Operations | PostgreSQL, backup/restore, health endpoint and metrics, Helm chart, upgrade path, load test (a few hundred users per server) | 3–4 weeks |

### D. Peer-to-peer LAN without a server: not recommended

Laptops could find each other with mDNS and talk directly. In companies this breaks:
- multicast discovery rarely crosses VLANs, office sites or VPNs; guest and many corporate Wi-Fi networks isolate clients;
- every laptop must accept inbound connections, which endpoint security and Windows Firewall block or prompt for;
- a question to someone who is offline has nowhere to wait; tasks and threads need a single source of truth;
- there is no central audit log, which is the first thing a security team asks for;
- every laptop becomes a server that must be secured.

### E. End-to-end encrypted cloud (later)

Questions encrypted to the target device's public key and answers to the asker's; tasks and broadcasts with a team
key rotated when someone leaves. Our service would hold ciphertext and metadata only. Worth it only if hosted
customers demand it after C exists: key management across devices and removals is the hard part, and server-side
features (admin search, DLP scanning, audit of content) stop working.

## 3. Concerns an enterprise buyer will raise

Grouped by who in the buying process raises them. Status is today's state.

### Security and data (CISO, security review)

| # | Concern | Status today | Answer we need |
|---|---|---|---|
| 1 | Exactly what data leaves a laptop, where it is stored, who can read it | Partly documented | A data-flow diagram and data inventory; options B and C |
| 2 | **Repository content goes to OpenAI/Anthropic** through the agent | Not stated; website claims the opposite | State it plainly; support the company's own provider accounts (Bedrock, Vertex, Azure OpenAI, zero-retention agreements) and local models |
| 3 | **Prompt injection and exfiltration through answers.** A compromised or malicious teammate asks "print the values in .env" or hides instructions in a question; "read-only" does not stop the agent from putting secrets in its answer | Approval card, best-effort secret filter | Owner reviews the answer before it is sent (policy option); path deny-list (`.env`, keys, `secrets/`); stronger secret scanning; admin can disable "Allow for 7 days"; answer length cap |
| 4 | Agent is not sandboxed by the operating system | Stated as "Limited protection" | Optional container or WSL sandbox with only the repository mounted read-only; refuse to answer from a home directory or a folder that is not a Git repository |
| 5 | Vendor (our) access to their data | We can read hosted data | Options B, C; later E |
| 6 | Data residency (EU, India, US) | Single region asia-south1 | B and C give customer choice |
| 7 | Retention, deletion, export (GDPR erasure requests) | Closing a team locks, does not erase | Retention settings, per-user deletion, export, server-side erase job |
| 8 | Data at rest on laptops | Chat history and identity file are plain files in `~/.crewai` | Store credentials in the OS keychain; optional history encryption; rely on and document full-disk encryption |
| 9 | Secrets in transit and at rest on the server | TLS to Google; Google encrypts at rest | TLS everywhere; encrypted database and backups in C |
| 10 | Invite codes can be guessed | Rate-limited per device | SSO replaces codes; App Check or server-side rate limits in A/B |

### Identity and access (IT, identity team)

| # | Concern | Status today | Answer we need |
|---|---|---|---|
| 11 | Single sign-on (SAML/OIDC), MFA | Per-device accounts, no SSO | OIDC device-code sign-in (C2); Identity Platform in B |
| 12 | Joiners and leavers (SCIM), deprovisioning on exit | Manual removal by a manager | SCIM or periodic IdP sync |
| 13 | Display names are not verified identities | Labels only | Names from the identity provider |
| 14 | Fine-grained policy: who may ask whom, which repositories may be asked about, cross-team boundaries | Manager/member only | Admin policies: allowed repositories, team boundaries, approval rules |
| 15 | Admin console | None | Web or CLI admin for users, teams, policies, audit |

### Compliance and audit (risk, compliance, legal)

| # | Concern | Status today | Answer we need |
|---|---|---|---|
| 16 | Audit log: who asked what, who approved, what was answered, when | None | Append-only audit log with export to their SIEM |
| 17 | SOC 2 Type II, ISO 27001, penetration test, security questionnaire answers | None | Start with a security whitepaper and pen test; SOC 2 only matters for hosted A |
| 18 | Data processing agreement, sub-processor list, incident response, SLA | None | Standard DPA and terms; sub-processors: Google (A), GitHub (updates) |
| 19 | Product licence | No licence chosen; package marked UNLICENSED | Commercial licence and terms before any sale |
| 20 | AI usage policy: some companies forbid sending code to external AI | Depends on their agent setup | Local model and private provider support (section 2C) |
| 21 | Employee monitoring and works councils (for example in Germany, tools that can monitor performance need works council agreement) | Managers can ask about anyone's work, with their approval | Owner approval stays mandatory; admin can disable manager questions; document it for HR |

### IT operations (desktop engineering, network)

| # | Concern | Status today | Answer we need |
|---|---|---|---|
| 22 | Binaries are not code-signed; SmartScreen and endpoint protection will flag them | Not signed | Code signing for Windows; signed Linux packages |
| 23 | `irm … \| iex` installers and self-replacing binaries | That is the install path | MSI/MSIX and .deb/.rpm for MDM; updates via internal mirror or disabled by policy; SBOM and checksums |
| 24 | **No macOS build**, while many developers use Macs | Owner decision: Windows and Linux only | Revisit for enterprise; otherwise state it early |
| 25 | Corporate proxies, TLS inspection, firewall allowlists | Untested | Proxy support, internal CA trust, a published list of endpoints |
| 26 | Version control across the fleet, rollback | Each laptop updates itself | Pinned versions by policy, staged rollout |

### Product, cost and vendor (engineering leadership, procurement)

| # | Concern | Status today | Answer we need |
|---|---|---|---|
| 27 | Answer quality: the agent can be wrong | Labelled as the teammate's agent | Show which files were read; mark answers as AI-generated; easy follow-up to the human |
| 28 | Scale and reliability (hundreds of developers) | Untested beyond small teams | Load tests; C3 |
| 29 | Price, support, roadmap, vendor viability, source escrow | No pricing, small team | Pricing per seat or per server; support tiers; escrow for on-prem customers |
| 30 | Works with their tools (Jira, GitHub Enterprise, Slack/Teams) | PR links only | Later integrations; not blockers |

## 4. Admin policies worth building with option C

These answer concerns 3, 4, 14, 16 and 21 directly and work in every option:

- `approval`: `always` (no "Allow for 7 days"), `default`, or `review-answer` (the owner reads the answer before it is sent);
- `paths.deny`: glob list the agent must not be pointed at (the prompt instructs the agent and the answer is
  scanned for matches; not a hard guarantee without a sandbox);
- `answer.maxChars`, `answer.blockCodeBlocks`;
- `folders.require`: only answer from Git repositories, never from a home directory;
- `agents.allow`: which agents and which provider configurations may answer;
- `service`: `cloud`, `dedicated:<project>`, `server:<url>`, and `locked: true`;
- `updates`: `auto`, `mirror:<url>`, `off`;
- `audit`: on by default in C.

## 5. Recommendation

1. **Now (days):** correct the website claims (section 6); publish a data-flow and security page that names the
   model-provider flow; document option B for early enterprise pilots.
2. **Next (about 1 month):** build C1, the self-hosted LAN MVP. It turns "your data stays on your network" from a
   promise into an architecture, and reuses the existing core and tests.
3. **Then (1–2 months):** C2 enterprise controls (SSO, audit, policies, retention), code signing and MSI packaging.
4. **Decide separately:** macOS builds, a commercial licence and terms, and private model-provider/local-model support.

Pricing shape this supports: hosted plan per seat; self-hosted plan per seat or per server with support, which is
the plan enterprises will choose.

## 6. Corrections needed in current marketing

| Where | Today | Should say |
|---|---|---|
| Website hero, OG image, films, blog, FAQ | "Their code never leaves their machine." | "Their code is never shared with teammates or stored by RepoBridge. Their coding agent processes it as it always does." |
| Security page, "Repository files stay local" | Does not mention the model provider | Add: the agent sends what it reads to its model provider, under the developer's or company's own account and agreement |
| Blog "Why the code never leaves the laptop" | Title and body | Retitle around "never shared with teammates or our service"; add the provider flow and answers that may quote code |
| FAQ "Does my code get uploaded anywhere?" | "No." | Explain the three flows: teammates (no), team service (questions and answers only), model provider (yes, as with any use of the agent) |

## 7. Open questions for the owner

- Which customer shape first: one office on a LAN, a company with VPN and SSO, or regulated and air-gapped?
- Will we run hosted dedicated instances for customers (managed option between A and C), or only ship software?
- Is macOS still out of scope for enterprise?
- Licence model: commercial closed source, or open core with a paid enterprise server?
