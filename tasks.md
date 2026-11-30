# crewAI tasks (standalone app)

- [x] **22. Add uninstall command.** `crewai --uninstall` removes the standalone executable or global npm install and extracted runtime cache, while preserving identity, settings and local chat history. Added help and README documentation. Typecheck passed. A disposable Windows binary smoke confirmed it removes the callable executable path and runtime cache while preserving identity/settings; Windows' detached cleanup of the renamed `.uninstall` file could not be verified because the sandbox stops the helper process. macOS/Linux uninstall was not run.
- [x] **23. Validate 0.4.1 release candidate.** Pushed commit `f858e63` and tag `crewai-v0.4.1`. Four platform builds and checks passed, but macOS CI test runs exposed timing flakes (first the review composer text, then focus tests); the publish job was skipped, so no 0.4.1 release was published. Kept the tag intact.
- [x] **24. Release 0.4.2 with uninstall support (2026-11-30).** Increased simulated typing delay and added render waits to stabilize UI tests. Limited releases to Windows x64 and Linux x64/arm64 per the owner's platform decision; updated `AGENTS.md`, the release workflow, builder, installer and platform docs. Local typecheck passed; all 150 tests passed; Linux installer syntax passed; Windows 0.4.2 binary built and passed `--version`, `--help` and embedded Firebase config checks. Pushed `fbc0531` and tag `crewai-v0.4.2`; GitHub Actions run 46454273787 passed all three builds and published the three binaries plus `SHA256SUMS` at https://github.com/Hemant9785/crewAI/releases/tag/crewai-v0.4.2. No macOS binary was built. The Windows post-exit removal of the renamed `.uninstall` file was not verified in this sandbox.

Ordered by dependency. Decisions and assumptions: [conversation_context.md](conversation_context.md). The earlier Herdr-based prototype and its planning documents were removed on 2026-11-23 (see task 13); they remain in git history.

- [x] **1. Inspect and preserve context.** Inspected folder, instructions and references; saved decisions, reference images and this checklist.
- [x] **2. Review and preserve Herdr work.** Legacy `herdr/`, `relay/` and docs were kept at the time and removed in task 13; the new app lives in `app/`.
- [x] **3. Scaffold app and core.** TypeScript + Ink + vitest project in `app/`; domain models, command parser, `Backend` interface with in-memory implementation, local config/history store, agent detection and runner for Codex and Claude.
- [x] **4. Firebase setup.** Firebase backend (device account auth, presence heartbeat, invites, tasks, messages, requests), Firestore rules and indexes, `firebase.json` with emulators, `.env` template and `--check`.
- [x] **5. Main application flow.** Chat UI: onboarding, resume picker, presence header, feed, composer with `/` menu and `@` picker, `/read` (local and teammate, offline reroute), consent card, `/task`, `/broadcast`, `/tasks` board, `/team`, `/agent`, plain-text local agent.
- [x] **6. Supporting features and polish.** Saved history and resume, `--demo` mode, README with Firebase setup, rules deploy script, error messages.
- [x] **7. Milestone verification.** Typecheck, unit/engine/UI tests, Firestore rules contract tests on the emulator, build, manual run on a real terminal.
- [x] **8. Ship the updater and fixes.** (Shipped as 0.3.4: 0.3.2 and 0.3.3 built on most platforms but failed CI on a screen-test race, fixed by deciding Tab inside the message box.) A real 0.3.3 binary updated itself to the published 0.3.4 with checksum verification, then reported up to date. Original scope: Test the self-updater, verify Windows replacement, document `--update` and `doctor`, bump the app version, push `main`, tag `crewai-v0.3.2`, and verify all five release assets plus a real 0.3.1-to-0.3.2 update.

Release progress (2026-11-23): Added updater coverage for rate-limit feed fallback, up-to-date and dry-run behavior, checksum rejection, and version validation before replacement. Verification passed: `npm.cmd exec -- vitest run` (124 tests), `npm.cmd exec -- tsc --noEmit`, and `npm.cmd run build`. A disposable Windows 0.3.1 executable updated itself from local 0.3.2 release assets, verified the checksum/version, replaced the running image, reported 0.3.2, and removed `.old` on the next start. README documents update and doctor; package and lockfile are 0.3.2. The changes are in local commit `e8f7ddf`.

Blocked release actions: `git push origin main` was rejected by automatic approval review because it would publish the repository's private contents and mutate shared `main`; the reviewer requires explicit authorization naming the destination and payload. No push or release tag was made. Next action: obtain approval to push the local release commits to `https://github.com/Hemant9785/crewAI` on `main`, then push `crewai-v0.3.2`, monitor all five builds, and test an installed 0.3.1 binary against the real release. The visual flicker fix also remains unconfirmed by eye in the owner's terminal; the automated terminal replay test passed earlier.

## Completion notes (2026-11-23)

**What changed**
- 3: `app/` project with `commands.ts`, `backend.ts`, `memoryBackend.ts`, `config.ts`, `agents.ts`.
- 4: `firebaseBackend.ts`, `firestore.rules`, `firebase.json`. Firebase-tools is pinned to v13 because Java 17 is installed (v15 needs Java 21).
- 5: `engine.ts` (all behavior, no UI) and `ui/*` (Ink screens).
- 6: `app/README.md`, `crewai --demo`, `crewai --check`, `npm run deploy:rules`. Deviation: the handwritten sketch's side panels are replaced by the `/tasks` board plus the single feed.

**Verification** (from `app/`)
- `npx tsc --noEmit` clean. `npm test`: 52 tests pass. `npm run emulators`: 12 contract tests pass against the real rules. `npm run build` OK.
- Manual: `node dist/cli.js --demo` on a real Windows terminal reached the onboarding screen; later screens were checked through rendered test frames only.

**Follow-up (same day)**
- Real Codex answered one question through the runner (about 22 s, `codex exec --sandbox read-only`). Claude is not installed on this machine, so its command is untested.
- Unsent messages (unknown teammate, no agent, failed send) are put back in the message box. 54 tests pass.
- The packed tarball installs into a clean folder and `crewai --version` / `--help` run. Windows now spawns agents without Node's shell-args warning.

**Real Firebase (2026-11-23)**
- Project `crewai-team-chat` (asia-south1) is live: Firestore database, deployed rules, Email/Password sign-in. `crewai --check` connects, and all 12 contract tests pass against it (`npm run test:live` in `app/`). Test users and data were deleted afterwards.

**Binaries (2026-11-23)**
- `npm run build:binary` (in `app/`) bundles the app with esbuild into a Node single-executable file. A launcher unpacks the bundle into `~/.crewai/bin` because Node 24 can only start CommonJS from a single executable and Ink needs an ES module.
- Windows x64 binary built and tested: `--version`, `--help`, `--check` (real Firebase, no local config) and the chat screen on a real terminal. The public Firebase config is embedded at build time.
- `.github/workflows/crewai-release.yml` builds Windows x64 and Linux x64/arm64 on their own runners and publishes them on a `crewai-v*` tag. Binaries are not code-signed.

**One-line installers (2026-11-23)**
- `tools/install-crewai.ps1` and `tools/install-crewai.sh` find the newest `crewai-v*` release, verify the SHA-256 checksum, and install without admin rights. Tested against a local fake release server: Windows (good download installed and ran; tampered download refused) and the shell script with a stub binary (same, plus no duplicate PATH lines, unsupported-OS error). Not tested against a real GitHub release or on Linux. The shell installer now rejects macOS because macOS binaries are not release targets.

**Split-view layout (B), 2026-11-23**
- Rebuilt the main screen from a printed log into a fixed full-screen layout: Team, Tasks (grouped, filtered Mine/All/Open, finished tasks collapsed, "more" markers, peek of the selected task) and a scrollable Conversation with a time column, colored speakers and day markers; a full task view with the wrapped description, people, timeline and actions; a one-line strip below 110 columns and one column below 80. New files: `ui/Panels.tsx`, `ui/TaskView.tsx`, `ui/feed.ts`, `ui/tasklist.ts`, `ui/textlayout.ts`, `ui/useTerminal.ts`, `testing/uiWorld.tsx`.
- Verification: typecheck clean, 108 tests (unit tests for wrapping, task grouping/windowing and feed lines; screen tests at 140/100/70 columns with 20 and 30 tasks, focus, the task view, approvals, scrolling). Also run on a real Windows terminal (120 columns): panels aligned, live broadcast and task arrived while open.
- Not verified: macOS/Linux terminals, very small heights (under about 15 rows), resizing a live window by hand, terminals without alternate-screen support. Mouse wheel is not handled.

**Flicker fix (2026-11-23)**
- Typing made the whole screen flicker: Ink's default renderer erases and redraws every line on each frame, and the terminal here does not honor synchronized output. Added `ui/frameStream.ts`, which keeps the previous frame and writes only changed lines at absolute positions (about 25 times fewer bytes per keystroke, about 4 times fewer over a whole session). Ink's own incremental mode was tried and rejected because it corrupted the screen.
- Verification: unit tests for the writer, and a replay test that records the real app's output (typing, task view, scrolling, a resize) and checks a terminal emulator shows the identical screen after every frame. 119 tests pass. Not yet confirmed by eye in the owner's terminal.

**Known limitations**
- Not tested: real Codex/Claude answers through the full flow, macOS and Linux, long pasted text.
- Not built: Google/Microsoft sign-in, admin controls, audit log, the team permission graph.
- Invite codes can be brute-forced by automated clients; add App Check or a rate-limited function before launch.
- Remote answers are not OS-sandboxed; the approval card says "Limited protection".
- Firebase's operator can read questions, answers, tasks and messages.

## Task discussions and pull request reviews (2026-11-23, in progress)

Owner request: the task area was too static (start/done only). Wanted: ask a follow-up about a task that only the person asked can see, and paste a pull request link with comments so chosen teammates can review it, built to market-ready quality.

- [x] **9. Data layer.** Private `threads` (follow-up or review) with `messages`, participants-only access in Firestore rules, an index for the thread list, a PR link validator (`pr.ts`, https only), in-memory and Firebase backends. 11 shared contract tests run against both the in-memory service and the real rules on the emulator (27 emulator tests pass).
- [x] **10. Engine and commands.** `/followup`, `/review` (`@team` supported), `/threads`; notifications in the chat feed for new questions, replies, approvals and change requests; per-conversation unread tracking; helpers for the screens. 10 engine and parser tests.
- [x] **11. Screens.** Threads view (list, messages, reply box, review verdict picker, open-link and close keys), unread badge in the header, "ask a follow-up" and a follow-up count in the task view. 6 screen tests. 150 tests pass.
- [x] **12. Deploy and release (0.4.0, 2026-11-23).** Rules and index deployed to `crewai-team-chat` (a read-only probe confirmed the index was ready); 0.4.0 published for all five platforms; a 0.3.3 build updated itself to it and the Linux installer ran it in WSL. Still not done: not seen yet in a real terminal, no macOS/Linux check, and `ctrl+o` (open in browser) is covered only by a unit test of the link check.
- Not built: attaching more reviewers to an existing review, editing or deleting messages, notifications while crewai is closed, fetching PR details from GitHub (links are never opened or fetched by crewai itself).

- [x] **13. Repository cleanup (2026-11-23).** Removed the Herdr fork (`herdr/`, about 3,150 tracked files), the Cloudflare relay (`relay/`), the old planning documents (`idea.md`, `spec.md`, `task.md`), `design/`, `spikes/`, `.codex/`, the old `docs/`, the Herdr installers and build script, the Herdr release workflow and a Herdr editor setting. Moved `review.txt` to `docs/code-review-2026-11-23.md`. Rewrote `README.md`, `AGENTS.md` and `.gitignore` for crewai only. Verified the app still typechecks, tests (150) and builds, and the remaining workflow only touches `app/`. Left alone: three local worktrees under `.worktrees/` whose branches (`ux-connections`, `ux-questions`, `ux-relay-trust`) hold 9 commits that are not in `main`, plus the untracked `aws_guide.txt`, `plan1.jpeg` and `website/`. No license has been chosen yet.

- [x] **14. Product Hunt positioning and brand-neutral assets (2026-11-23).** Captured the website direction and use cases in [`website/marketing-brief.md`](website/marketing-brief.md). Created an editable 25-second browser animation and storyboard for the cross-repo question handoff in `website/assets/`; the local HTTP route and JavaScript syntax were checked. Visual browser QA was unavailable because the in-app browser host did not connect. Final MP4/GIF export and real-product UI capture are still open. Naming research is recorded in the brief, but the owner has deferred choosing a name. No domain is selected or registered.
- [x] **15. Current workflow marketing asset (2026-11-23).** Added an editable 29-second â€œwithout the projectâ€ animation and storyboard in `website/assets/`. It uses two Open Peeps characters under CC0 and shows the manual team-chat â†’ return to desk â†’ local Codex â†’ reply sequence. The page and character route return HTTP 200, embedded JavaScript passes `node --check`, and the first frame was visually checked from an Edge headless screenshot. Endpoint/answer are illustrative. Full playback review, MP4/GIF export, and mobile review are not done.

- [x] **16. Brand-neutral landing page preview (2026-11-23).** Added a static landing page in `website/` covering the cross-repository question, owner approval, local repository boundary, tasks and private PR reviews. Includes a switcher for the existing workflow animations. Verified local HTTP availability and JavaScript syntax. Browser visual and mobile review, analytics, waitlist, install action and public deployment remain open.

- [x] **17. Collaboration-led launch page redesign (2026-11-24).** Redesigned the homepage, docs page and embedded workflow player with a shared Console theme, clearer page hierarchy and responsive layouts. Preserved the installer commands/tabs, docs and release destinations, routes and script hooks; added aliases for existing docs navigation fragments. Hallmark static active-page audit: 0 FAIL, 0 REFLEX; kept 33/33 active links and 13/13 hooks. Deployed `website/public` to linked Vercel production; deployment reported READY and aliased `https://team-chat-for-agents.vercel.app`. Direct production requests returned 200 for `/`, `/docs` and both workflow modes; homepage response contains the redesign copy. Final post-fix rendered sweep remains incomplete because Hallmark renderer stalled. Conversion tracking is not built. Three redundant automation bypass tokens created by parallel CLI checks were revoked; Vercel requires one system-designated bypass token to remain.

- [x] **18. Simplified workflow animations (2026-11-24).** Replaced the homepageâ€™s old animation embeds with one editable 16-second animation supporting before/after modes. Each has four concise scenes; the proposed flow visibly includes owner approval and local agent execution. Both local routes return HTTP 200, and embedded JavaScript plus site script pass `node --check`. Visual playback, mobile review and MP4 export remain open; no live deployment was made.

- [x] **19. Herdr-inspired motion pass (2026-11-24).** Reviewed herdr.dev for its product-first motion approach. Replaced the static landing hero image with a looping illustrative team conversation and moved the simplified before/after player directly after the hero. Reduced-motion preference is supported. Verified local homepage and both animation routes return HTTP 200, site JavaScript parses, and homepage section order is hero â†’ workflow player â†’ product. Browser visual playback and production deployment remain open.


- [x] **20. Production website deployment (2026-11-24).** Linked `website/public` to Vercel project `team-chat-for-agents` and deployed production. Vercel reported READY and aliased `https://team-chat-for-agents.vercel.app/`. Public checks returned HTTP 200 for the homepage, docs and both clean animation routes (`?mode=before` and `?mode=after`); homepage title matched the new build. The CLI reported `vercel_authentication` in deployment protection metadata, but these public routes were reachable without auth from the CLI host. Visual playback and mobile review remain open. Vercel-created `.env.local` and `.vercel` files are ignored locally and contain no details in this log.

- [x] **21. Hallmark design skill setup (2026-11-24).** Researched Hallmark v2.0.0 and installed its Codex skill globally at `~/.agents/skills/hallmark`, outside the repository. Verified `SKILL.md`, references, scripts, and recognition via `npx --yes skills ls --global`; no project clone, dependency, or app code was added. Hallmark has not yet been applied to the website or app. Browser-render lint requires `puppeteer-core` and Chrome; that check was not run.

- [x] **22. `/invite` and `/team switch` (2026-11-30).** Owner request: a member or owner could not move to another team, and inviting needed `/team invite`. `/invite` is now a shortcut (`/team invite` still works; text after `/invite` is rejected). `/team switch` stops the engine and returns to the join or create screen without leaving the team. Because an invite code cannot add someone who is already a member, the device remembers up to 8 teams it switched away from and offers "Back to <team>"; one it no longer belongs to is removed from the list. `/team leave` is unchanged and the owner still cannot leave. No backend or rules change. Verified: `npx tsc --noEmit` and 157 tests pass, including 7 new ones in `app/src/ui/teamSwitch.test.tsx`. Not verified: a real terminal, and the live team service. Limits: "Back to" works only on the same device with the same settings file; a team already set aside by renaming `settings.json` by hand is not listed; local past chats are listed per folder, not per team. Released as 0.4.3.
