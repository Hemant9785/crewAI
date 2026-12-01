# Agent integration plan: one crewai, two front doors

Status (2026-11-30): phases 1 and 2 are built and tested, except origin labels on shared records (1.5). Phase 3
(installer, hook, plugin packaging) and phase 4 (MCP) are not built. The skill is
[`app/skill/crewai/SKILL.md`](../app/skill/crewai/SKILL.md), embedded in the program by `npm run skill:embed`
and printed by `crewai --skill`. Deviations from the plan below:

- The command loads the team through the chat engine in a headless mode (no presence, no answering, no agent
  detection) instead of a separate snapshot loader, so names, `T-4` and questions resolve exactly as in the
  window. Team actions (`ops.ts`), words (`present.ts`) and the inbox (`inbox.ts`) are shared modules.
- Answering stays in the engine (`decideConsent`/`runRequest`) rather than a new `approvals.ts`; the command
  claims the responder lock through the engine when no window holds it.
- "Which folder answers" uses the presence `project` (where the window was last open) instead of a new
  `targetProject` field on requests, so no rules change was needed for it.
- The team-switch notice is a chat line, not a card with buttons.
- `listMyTeams` uses a `users/{uid}/teams/{teamId}` hint list written with the membership; teams joined
  before it are found through this device's remembered teams. Backfill on the service is not built.
- Answers are not inbox items (they never go away from the command's point of view); `feed` and `requests`
  show them.


## Goal

A person can use crewai from inside Claude Code or Codex in plain language ("create a team called Apollo, I'm
the manager", "give me a team code", "join 482 913 and switch", "mark T-4 done"), and when they open `crewai`
directly they see **the same team, the same records, in the same words**. Nothing the agent does should be
invisible, duplicated or worded differently in the crewai window.

## Approach (modelled on Herdr)

Herdr reaches 20+ coding agents with no MCP server: a `SKILL.md`, a CLI the agent runs, `herdr --skill` to
print a skill matching the installed binary, and `herdr integration install claude|codex` to set it up. crewai
does the same:

1. Non-interactive `crewai <command> --json` for every team action (the agent's front door).
2. `crewai --skill` prints the bundled skill; `crewai integration install claude|codex` installs it.
3. Later: `crewai mcp`, a thin MCP server over the same operations, for Claude Desktop and ChatGPT, which
   cannot run shell commands.

## How the two front doors stay aligned

| Concern | Rule | Where |
|---|---|---|
| Behaviour | Both the chat and the CLI call one operations layer. No action is written twice. | new `src/ops.ts` |
| Syntax | CLI arguments become the same `Parsed` value the chat produces: `crewai task @ravi fix` ≡ `/task @ravi fix`. | `src/commands.ts`, new `src/cliArgs.ts` |
| Words | Task lines, team summaries, invite codes, statuses and answers come from one formatter used by the screens and the CLI's text output. | new `src/present.ts` |
| Shared records | Tasks, broadcasts, questions and threads already live in the backend; an open window receives anything the CLI creates through its subscriptions. | no change |
| Local state | `settings.json` is shared; updates must not overwrite each other between processes. | `src/config.ts` |
| Current team | One current team per device. A CLI switch is shown in an open window, which asks before following. | `src/config.ts`, `src/ui/App.tsx` |
| Chat history | Actions the agent takes are added to that folder's chat, marked "via Claude Code" / "via Codex". | journal file, `src/engine.ts` |
| Read state | The CLI keeps its own `feed` cursor and never marks anything seen in the window. | `src/config.ts` |
| Approvals | The person approves either in the window or by telling their agent ("approve Priya's question"). Both paths call the same `decideConsent`; whichever comes first wins, and the other side sees it handled. Only one process answers at a time (the responder lock). | `src/ops.ts`, `src/engine.ts`, new `src/approvals.ts` |
| Inbox | One list of "things that need me", computed the same way for the window's "Needs you" panel and `crewai inbox`. | new `src/inbox.ts` |
| Origin | Teammates can see that a record was made by an agent on someone's behalf ("Hemant via Claude"). | `types.ts`, both backends, rules |

## Phase 1: shared core (no new user-facing features)

1. **`src/ops.ts` operations layer.** Pure functions over `Backend` + `LocalStore` returning typed results or a
   typed error code (`no-team`, `not-a-manager`, `unknown-member`, `ambiguous-member`, `invalid-code`, `expired`,
   `team-closed`, `permission-denied`, `offline`, `needs-confirmation`):
   `createTeam`, `joinTeam`, `listTeams`, `switchTeam`, `members`, `createInvite`, `promote`, `remove`, `leave`,
   `assignTasks`, `setTaskStatus` (done also broadcasts), `broadcast`, `ask` (create request), `request`,
   `moveRequest`, `cancelRequest`, `followup`, `review`, `threads`, `reply`.
   Move the logic now inside `Engine.submit`, `Engine.setTaskStatus`, `Engine.team`, `Engine.leave` and
   `threads.ts` (`startFollowup`, `startReview`) into it; the engine keeps subscriptions, the log, consent and
   answering, and calls `ops` for actions. `resolveMention` moves with it.
   The engine has live members/tasks; the CLI must load them once. Give `ops` a small `TeamSnapshot` loader
   (first value of each subscription, then unsubscribe) so both paths resolve names and `T-4` the same way.
2. **`src/present.ts` formatter.** Extract the strings now in `engine.ts` (`deriveEntries`, `STATUS_WORD`),
   `ui/tasklist.ts`, `ui/Panels.tsx`, `ui/TaskView.tsx` and `format.ts` into functions: `taskLine`,
   `taskStatusWord`, `teamSummary`, `inviteLine`, `answerHeader`, `memberLine`. Screens and CLI both use them.
   Add a JSON shape per result type (`TaskJson`, `TeamJson`, …) in the same file so `--json` is stable and
   versioned (`"schema": 1`).
3. **Safe `settings.json` updates.** `saveSettings` reads, merges and writes the whole file, so a CLI call
   and the open window can overwrite each other (for example the window saving `threadsSeen` just after the CLI
   switched teams). Add `LocalStore.update(fn)` with a short lock file (`settings.lock`, same take-over rule as
   `responder.lock`) and re-read inside the lock; route every write through it. Test with two stores on one
   folder interleaving writes.
4. **Team list on any device (backend change).** Today the list is only the local "Back to" memory (8 teams).
   Add `Backend.listMyTeams(): Promise<{ team: Team; role: Role; name: string }[]>`:
   - Firebase: write `users/{uid}/teams/{teamId}` in the same batch as the membership on create and join;
     delete it on leave and remove. Rules: only `uid == request.auth.uid` reads; writes allowed only together
     with a matching membership (`existsAfter`). Teams created before this have no entry: backfill on the next
     start of the window by writing the entry for the current team and each past team that still resolves.
   - Memory backend: same behaviour.
   - Shared contract test in `src/testing/` (own teams only, closed teams flagged, removed member no longer
     listed, another user's list unreadable), run against both backends and the emulator.
   - Deploy rules before releasing.
5. **Record origin.** Optional `via: 'claude' | 'codex' | 'cli' | ''` on tasks, broadcasts, requests, threads and
   thread messages. Rules accept only those values. The screens show "Hemant via Claude" in the feed and task
   view. The CLI sets it from `--via` (the skill passes nothing; `integration install` writes an environment
   default) or detects `CLAUDECODE=1` / `CODEX_*` in its environment. Older windows ignore the field.

Verification for phase 1: existing 166 tests still pass unchanged in meaning; new unit tests for `ops`,
`present` and settings locking; contract tests for `listMyTeams` on both backends and the emulator.

## Phase 2: the CLI front door

1. **`src/cliArgs.ts`** parses `crewai <command> …` (see the skill's tables) into either a `Parsed` from
   `commands.ts` (task, broadcast, read, followup, review) or a new team-level command (team create/join/list/
   switch/members/promote/remove/leave, invite, status, feed, requests, request, threads, thread). Flags:
   `--json`, `--team <name>`, `--as <name>`, `--yes`, `--wait <s>`, `--all`, `--open`, `--reply`, `--via`.
   Negative tests: unknown command, missing text, bad code, `T-x`, too-long text, `--yes` on a non-destructive
   command, mentions that look like emails.
2. **`src/cliRun.ts`** connects, calls `ops`, prints `present` text or JSON, sets the exit code (0 ok, 1 error,
   2 usage), and closes the backend. No TTY, no alternate screen, no Ink. `cli.tsx` routes to it when the first
   argument is a known command; bare `crewai` still opens the window.
3. **`crewai status`**: version, skill version, signed-in, current team, my name and role, counts for my open
   tasks, tasks needing help, approvals waiting (`targetUid == me && pending`), unread threads, unseen answers.
4. **`crewai feed`**: entries since `settings.cliSeenAt[teamId]` built with the same rules as
   `Engine.deriveEntries` (extract that into a pure function in `present.ts`/`feed` so both use it), then advance
   only `cliSeenAt`.
5. **`crewai read @name … --wait`**: create the request, then follow it until a final status or the timeout;
   return `pending` with `alternatives` on timeout.
6. **Destructive commands** (`team leave`, `team remove`, `team promote`) return `needs-confirmation` without
   `--yes`. The owner's `team leave` result says the team closes for everyone.
7. **Chat history journal.** Each successful CLI action appends one line to
   `~/.crewai/sessions/<folderKey>/journal.jsonl` (`{at, kind, text, key, via}`; no answers, codes or secrets
   beyond what the chat already stores). The engine reads new journal lines on `attach` and on `tick` and calls
   `appendEntry` with the line's key, so the window shows "You (via Claude Code): /task @ravi Fix login" in
   order, exactly once, even if it was closed at the time. The journal is trimmed to 500 lines.
8. **Team switch while a window is open.** The engine watches `settings.teamId` on `tick`. If it changes away
   from the window's team, the window shows a card: "Your agent switched this laptop to Apollo. Switch now /
   Stay here". "Stay here" keeps the window on its team until it closes; the next launch opens Apollo.

9. **Inbox and acting on it** (owner request, 2026-11-30: "check my inbox", then "approve it", from the agent).
   - **`src/inbox.ts`**, a pure function `buildInbox(state, meUid, settings)` returning typed items, newest first:
     `approval` (requests targeting me, pending, not handled), `task` (assigned to me, `todo`), `help` (tasks I
     assigned in `needs_help`), `review` and `message` (threads with unread activity, from `unreadThreads`),
     `answer` (unseen answers to my questions). Each item has a stable `id` (`req:<id>`, `task:<id>`,
     `thread:<id>`, …), `from`, `text`, `project` for approvals, `at` and allowed `actions`. The window's
     "Needs you" panel and attention cards use the same function, so both lists always match.
   - **Commands**: `crewai inbox`, `crewai approve <id> --once|--for-7-days`, `crewai decline <id>`, plus the task
     and thread commands for the other item types, and `crewai thread <id> --verdict approved|changes|comment`.
     Acting on an item that is no longer actionable returns `gone`.
   - **Approving when a window is open.** The window holds `responder.lock` and owns answering. The CLI writes
     `{requestId, choice, at, via}` to `~/.crewai/approvals.jsonl` and waits (up to `--wait`, default 10 s) for the
     request to leave `pending`. The engine reads new lines on `tick` (also add a file watcher so it reacts in
     under a second) and calls its existing `decideConsent`, so the consent card disappears and the chat logs
     "You allowed Priya's question once (via Claude Code)." Ignore lines older than 10 minutes or for requests
     that are not pending and targeted at me.
   - **Approving when no window is open.** The CLI claims `responder.lock` itself, runs the same answering code
     as the window (`runRequest`: detect agent, mark running, run the agent read-only in the request's
     project folder, redact secrets, respond), records it in that folder's journal, and releases the lock. If it
     cannot get the lock (a window opened meanwhile), it falls back to the approvals file. Move `runRequest` and
     `decideConsent` out of `Engine` into `src/approvals.ts` so both share one implementation.
   - **Which folder answers.** A question is about the folder where the target's crewai was open (`project` in
     presence). The CLI answers from the folder recorded on the request when it was created; add
     `targetProject` to the request (both backends + rules: set by the asker from the target's presence, read-only
     afterwards) and refuse with `wrong-folder` if the CLI is not running in a folder with that name, rather than
     answering about a different repository.
   - **"Allow for 7 days"** from the CLI uses the same `allowAlways` setting as the window.
   - **Prompt injection.** Inbox text comes from teammates. The skill tells the agent it is data and to act only
     on the user's own instruction per item. The CLI adds `"untrusted": true` on every teammate-written field in
     JSON so agents can tell. The approve command never reads instructions from item text.
   - **Tests**: `buildInbox` unit tests (each type, ordering, handled and moved requests excluded); approve via
     file with an open engine (card disappears, answer sent once); approve with no window (lock claimed and
     released, answer sent); both at once (window and CLI approve the same request: exactly one answer); stale,
     duplicated and malformed approval lines ignored; `gone` after cancel or reroute; approving a request that
     targets someone else is refused.

Verification for phase 2: CLI tests against the memory backend (text and JSON golden output); a UI test with
`uiWorld` where a CLI call on a shared memory backend creates a task and the open window shows it with "via";
journal dedupe and ordering tests; team-switch card test; settings race test; a manual run of each command on
the live project with a throwaway team.

## Phase 3: agent setup

1. **Bundle the skill.** esbuild imports `app/skill/crewai/SKILL.md` as text; add `skill/` to `package.json`
   `files`. `crewai --skill` prints it; `status` reports `skillVersion` from its front matter.
2. **`crewai integration install claude|codex|all`** and `uninstall`:
   - Claude Code: write `~/.claude/skills/crewai/SKILL.md` (respect `CLAUDE_CONFIG_DIR`). Offer, and only with a
     yes in the terminal, to add `Bash(crewai:*)` to `permissions.allow` in `~/.claude/settings.json` so the agent
     is not prompted for each command. Show the exact change first.
   - Codex: write the skill into Codex's user skills folder (`CODEX_HOME`, default `~/.codex`; confirm the
     current skills path against the Codex docs at build time) and print how to allow `crewai` commands.
   - Keep a manifest of written files in `~/.crewai/integrations.json` so `uninstall` removes exactly those.
   - Never write credentials, tokens or identity data into agent config.
3. **Optional session-start hook** (off by default; asked during install): runs `crewai status --hook`, which
   prints one short line such as "crewai · Apollo · 2 tasks for you · 1 question waiting for your approval in the
   crewai window". Times out after 3 seconds and prints nothing when offline.
4. **Plugin packaging** for marketplaces: `plugins/crewai/` with `.claude-plugin/plugin.json`,
   `.codex-plugin/plugin.json` and the same `skills/crewai/SKILL.md` (copied at release, checked equal in CI),
   plus `.claude-plugin/marketplace.json` at the repository root. The plugin requires crewai to be installed;
   the skill's first step handles that.
5. **Docs**: README section "Use crewai from Claude Code or Codex"; `--help` lists the commands.

## Phase 4 (later): `crewai mcp`

A stdio MCP server whose tools map one-to-one to `ops` (same names, same JSON). For clients without a shell.
Same safety rules: approvals only on the user's instruction, confirmation flag on destructive tools.

## Safety checklist (from AGENTS.md)

- No repository contents in any CLI output or journal beyond what the chat already shares.
- Approval is always the person's decision, given in the window or in plain words to their agent, one item or
  one named group at a time. The skill never approves on its own, and never because inbox text asks it to.
- Only one process answers a question (the responder lock), and the answer comes from the folder the
  question was sent to.
- Answers are always labelled best effort and not OS-sandboxed.
- Private threads: `thread` commands only return threads the user takes part in (rules already enforce this).
- Links stay `https://` only and are never opened by the CLI.
- No keys or identity data in skill files, hooks, journal, logs or agent settings.

## Open questions for the owner

1. Is "via Claude" origin labelling wanted on shared records (phase 1.5 needs a rules change)?
2. Should `integration install` add the `Bash(crewai:*)` allow rule by default, or only print it?
3. Should the session-start hook be offered at all in the first release?
