#!/usr/bin/env node
import { render } from 'ink';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { runIntegration } from './integration.js';
import { realAgentRunner } from './agents.js';
import type { Backend } from './backend.js';
import { LocalStore } from './config.js';
import { createDemo } from './demo.js';
import { collectDoctor } from './doctor.js';
import type { Engine } from './engine.js';
import { createInterface } from 'node:readline/promises';
import { SETUP_HINT, firebaseSource, loadFirebaseSettings } from './firebaseConfig.js';
import { App } from './ui/App.js';
import { withFrameWriter } from './ui/frameStream.js';
import { formatCode } from './format.js';
import { cleanupAfterUpdate, latestTag, realFetcher, runUpdate } from './update.js';
import { uninstall } from './uninstall.js';
import { isCliCommand } from './cliArgs.js';
import { runCli } from './cliRun.js';
import { OpsError } from './ops.js';
import { SKILL_TEXT, SKILL_VERSION } from './skillText.js';
import { connectSignedIn, login, logout, type Interactive } from './signIn.js';
import { openUrl } from './openUrl.js';
import { SignInError } from './login.js';

/** Replaced at build time by scripts/build-binary.mjs for the standalone binaries. */
declare const __CREWAI_VERSION__: string | undefined;

function version(): string {
  if (typeof __CREWAI_VERSION__ !== 'undefined') return __CREWAI_VERSION__;
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return 'dev';
  }
}

const HELP = `crewai ${version()}

Team chat for coding agents. Run it in a project folder.

  crewai              open the chat (the first time, it signs you in through your browser)
  crewai login        sign in with Google or GitHub on aimeet.dev (crewai login --no-browser over SSH)
  crewai logout       sign out on this computer
  crewai --update     update crewai to the latest release (also: crewai update)
  crewai --uninstall  remove crewai (keeps your identity, settings and chat history)
  crewai update --dry-run   only check whether an update is available
  crewai doctor       show version, install location, agents, service and update status
  crewai --demo       try it with simulated teammates (no account needed)
  crewai --check      check the connection to your team service
  crewai --version
  crewai --skill      print the skill that teaches Claude Code or Codex to use crewai
  crewai integration install   install that skill for Codex and Claude Code (--codex or --claude for one;
                               also: integration status, integration uninstall)

Commands for coding agents and scripts (add --json): crewai status, inbox, approve <id>, decline <id>,
team create|join|list|switch|members, invite, task, tasks, broadcast, read, requests, request, followup,
review, threads, thread, feed. A command with missing words prints its usage.

Inside the chat: /read  /task  /broadcast  /tasks  /invite  /team  /agent  /new  /help
`;

/** Loads ~/.crewai/.env when present. */
function loadEnv(dir: string): void {
  const envFile = join(dir, '.env');
  if (!existsSync(envFile)) return;
  try {
    process.loadEnvFile(envFile);
  } catch {
    /* ignore a malformed file */
  }
}

/** Plain terminal questions for signing in, before the full-screen chat starts. */
async function withTerminal<T>(fn: (io: Interactive) => Promise<T>): Promise<T> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  rl.on('close', () => (closed = true));
  try {
    return await fn({
      say: (line) => process.stdout.write(`${line}\n`),
      ask: async (prompt) => (closed ? null : rl.question(prompt).catch(() => null)),
      open: (url) => openUrl(url),
    });
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  cleanupAfterUpdate(); // remove the previous program left behind by an update, whatever was asked for
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  if (args.includes('--config-status')) {
    // Offline check of where the team service settings come from (used by the release smoke test).
    process.stdout.write(`firebase config: ${firebaseSource(new LocalStore().dir)}\n`);
    return 0;
  }

  const first = args[0];
  if (args.includes('--skill') || first === 'skill') {
    process.stdout.write(SKILL_TEXT);
    return 0;
  }
  if (first === 'integration') {
    const r = runIntegration(args, homedir(), SKILL_TEXT);
    const out = args.includes('--json') ? `${JSON.stringify(r.json, null, 2)}\n` : `${r.text}\n`;
    (r.code === 0 ? process.stdout : process.stderr).write(out);
    return r.code;
  }
  if (isCliCommand(first)) {
    const cstore = new LocalStore();
    const result = await runCli(args, {
      store: cstore,
      runner: realAgentRunner,
      folder: process.cwd(),
      env: process.env,
      version: version(),
      skillVersion: SKILL_VERSION,
      connect: async () => {
        loadEnv(cstore.dir);
        const cfg = loadFirebaseSettings(cstore.dir);
        if (!cfg) throw new OpsError('not-configured', SETUP_HINT);
        return connectSignedIn(cfg, cstore);
      },
    });
    const json = args.includes('--json');
    const out = json ? `${JSON.stringify(result.json, null, 2)}\n` : `${result.text}\n`;
    (result.code === 0 || json ? process.stdout : process.stderr).write(out);
    return result.code;
  }
  if (first === 'login' || first === 'logout') {
    const lstore = new LocalStore();
    loadEnv(lstore.dir);
    const cfg = loadFirebaseSettings(lstore.dir);
    if (first === 'logout') {
      const who = await logout(cfg, lstore);
      process.stdout.write(who ? `Signed out ${who}. Run crewai login to sign in again.\n` : 'You were not signed in.\n');
      return 0;
    }
    if (!cfg) {
      process.stderr.write(`${SETUP_HINT}\n`);
      return 1;
    }
    if (!process.stdin.isTTY) {
      process.stderr.write('crewai login needs an interactive terminal.\n');
      return 1;
    }
    try {
      const r = await withTerminal((io) => login(cfg, lstore, { ...io, listen: !args.includes('--no-browser') }));
      process.stdout.write(`Signed in as ${r.email || r.name || r.uid}. Run crewai in a project folder to start.\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`${e instanceof SignInError || e instanceof Error ? e.message : 'Signing in did not work.'}\n`);
      return 1;
    }
  }
  if (args.includes('--uninstall') || first === 'uninstall') {
    const result = await uninstall();
    (result.ok ? process.stdout : process.stderr).write(`${result.message}\n`);
    return result.ok ? 0 : 1;
  }
  if (args.includes('--update') || first === 'update') {
    const result = await runUpdate({
      current: version(),
      dryRun: args.includes('--dry-run') || args.includes('--check-update'),
      log: (line) => process.stdout.write(`${line}\n`),
    });
    (result.status === 'error' ? process.stderr : process.stdout).write(`${result.message}\n`);
    return result.status === 'error' ? 1 : 0;
  }
  if (args.includes('--doctor') || first === 'doctor') {
    const dstore = new LocalStore();
    const envPath = join(dstore.dir, '.env');
    if (existsSync(envPath)) {
      try {
        process.loadEnvFile(envPath);
      } catch {
        /* ignore a malformed file */
      }
    }
    const cfg = loadFirebaseSettings(dstore.dir);
    const report = await collectDoctor({
      version: version(),
      execPath: process.execPath,
      dataDir: dstore.dir,
      teamName: dstore.settings().teamName,
      agentPref: dstore.settings().agent,
      detectAgents: () => realAgentRunner.detect(),
      service: cfg
        ? {
            project: cfg.projectId,
            source: firebaseSource(dstore.dir),
            connect: async () => {
              const b = await connectSignedIn(cfg, dstore);
              await b.close();
            },
          }
        : null,
      latestTag: () => latestTag(realFetcher),
    });
    process.stdout.write(`${report.lines.join('\n')}\n`);
    return report.ok ? 0 : 1;
  }

  const demo = args.includes('--demo');
  let store = new LocalStore();
  let backend: Backend;
  let runner = realAgentRunner;
  let stopDemo: (() => Promise<void>) | null = null;

  if (demo) {
    const d = await createDemo();
    store = d.store;
    backend = d.backend;
    runner = d.runner;
    stopDemo = d.stop;
    process.stdout.write(`Demo team ready. To join it, choose "Join a team" and enter ${formatCode(d.code)}.\n`);
  } else {
    const envFile = join(store.dir, '.env');
    if (existsSync(envFile)) {
      try {
        process.loadEnvFile(envFile);
      } catch {
        /* ignore a malformed file */
      }
    }
    const cfg = loadFirebaseSettings(store.dir);
    if (!cfg) {
      process.stderr.write(`${SETUP_HINT}\n`);
      return 1;
    }
    try {
      backend = await withTerminal((io) => connectSignedIn(cfg, store, process.stdin.isTTY ? io : null));
    } catch (e) {
      process.stderr.write(`Couldn't connect: ${e instanceof Error ? e.message : 'unknown error'}\n`);
      return 1;
    }
    if (args.includes('--check')) {
      process.stdout.write(`Connected to Firebase project ${cfg.projectId}${cfg.emulator ? ' (emulator)' : ''}. Signed in.\n`);
      await backend.close();
      return 0;
    }
  }

  if (!process.stdin.isTTY) {
    process.stderr.write('crewai needs an interactive terminal.\n');
    await backend.close();
    return 1;
  }

  const holder: { engine?: Engine } = {};
  // Full-screen layout: use the terminal's alternate screen so the panels do not scroll into the
  // user's shell history, and always restore it, even on a crash or Ctrl+C.
  const fullScreen = Boolean(process.stdout.isTTY);
  const ESC = String.fromCharCode(27);
  const leave = () => {
    if (fullScreen) process.stdout.write(`${ESC}[?1049l${ESC}[?25h`);
  };
  if (fullScreen) process.stdout.write(`${ESC}[?1049h${ESC}[2J${ESC}[H`);
  process.once('exit', leave);
  let app;
  try {
    // The frame writer rewrites only the lines that changed. Ink's default erases and redraws the whole
    // screen on every keystroke (about 25 times more output with the split view), which visibly flickers.
    app = render(<App backend={backend} store={store} runner={runner} folder={process.cwd()} holder={holder} openLink={demo ? undefined : openUrl} />, {
      stdout: fullScreen ? withFrameWriter(process.stdout) : process.stdout,
    });
    await app.waitUntilExit();
  } finally {
    leave();
  }
  await holder.engine?.stop();
  await stopDemo?.();
  await backend.close();
  return 0;
}

// A short pause lets network handles finish closing; exiting at once can trip a libuv assertion on Windows.
const exitSoon = (code: number) => setTimeout(() => process.exit(code), 150);
main().then(exitSoon, (e: unknown) => {
  process.stderr.write(`crewai stopped: ${e instanceof Error ? e.message : String(e)}\n`);
  exitSoon(1);
});
