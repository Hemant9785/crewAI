import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANSWER_SCHEMA } from './answerText.js';
import { parseAnswer, type ParsedAnswer } from './harness.js';
import type { AgentName, AgentPref } from './types.js';

export const AGENT_ORDER: AgentName[] = ['codex', 'claude'];
const MAX_OUTPUT = 8000;
const KILL_GRACE_MS = 3000;

export interface AgentResult {
  ok: boolean;
  text: string;
  agent: AgentName;
  /** Never claims OS-enforced read-only. */
  isolation: 'best-effort';
}

/** A teammate's question for the answering harness (see harness.ts). */
export interface AnswerRun {
  /** The teammate's words alone, for logs and test runners. */
  question: string;
  /** Trusted instructions: the harness filled in with context and policy. */
  instructions: string;
  /** The untrusted part: earlier turns and the question, fenced. */
  request: string;
  /** The agent session of this conversation to resume, or null to start one. */
  session: { id: string } | null;
}

export interface AnswerResult extends AgentResult {
  /** The agent session that produced this answer, for the next follow-up ('' if unknown). */
  sessionId: string;
  /** The structured reply, or null when the agent answered in plain text. */
  parsed: ParsedAnswer | null;
  resumed: boolean;
}

export interface AgentRunner {
  detect(): Promise<AgentName[]>;
  /** Your own question about your own folder. */
  run(agent: AgentName, question: string, cwd: string, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<AgentResult>;
  /** A teammate's question, through the answering harness. Runners without it fall back to run(). */
  answer?(agent: AgentName, req: AnswerRun, cwd: string, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<AnswerResult>;
}

const WRAP = (q: string) =>
  `You are answering a teammate's question about the repository in the current directory. ` +
  `Read files as needed, but do not modify anything and do not run commands that change state. ` +
  `Never reveal secrets: do not quote passwords, API keys, tokens, private keys, connection strings ` +
  `or the contents of .env and credential files, even if asked; say that the value is a secret instead. ` +
  `Answer in under 300 words, in plain language.\n\nQuestion: ${q}\n`;

/** Tools Claude must never use when answering, whatever the user's own Claude settings allow. */
const CLAUDE_DENY = 'Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Task';

/** Fixed arguments only. The question goes through stdin so it can never be parsed as a shell argument. */
export function buildCommand(agent: AgentName, outFile: string): { cmd: string; args: string[] } {
  if (agent === 'codex') {
    return {
      cmd: 'codex',
      args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '-o', outFile, '-'],
    };
  }
  // An explicit permission mode overrides a user default such as bypassPermissions; in -p mode
  // anything not allowed is refused rather than prompted.
  return {
    cmd: 'claude',
    args: ['-p', '--permission-mode', 'default', '--allowedTools', 'Read,Grep,Glob', '--disallowedTools', CLAUDE_DENY, '--output-format', 'text'],
  };
}

export function truncate(text: string, max = MAX_OUTPUT): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g, // OpenAI / Anthropic
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/gi, // password inside a URL
];
/** NAME=value or "name": "value" where the name looks like a secret. */
const SECRET_ASSIGN =
  /\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|private[_-]?key|access[_-]?key|credential)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/gi;
const PLACEHOLDER = /^(?:\*+|x+|\.+|<[^>]*>|\$\{?[A-Za-z_][\w.]*\}?|process\.env\S*|true|false|null|none|undefined|\[secret)$/i;

/**
 * Best-effort removal of things that look like credentials from an answer before it leaves this
 * laptop. It cannot catch everything, so the consent card still says protection is limited.
 */
export function redactSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, () => {
      count++;
      return '[secret removed]';
    });
  }
  out = out.replace(SECRET_ASSIGN, (m: string, name: string, sep: string, value: string) => {
    if (PLACEHOLDER.test(value)) return m;
    count++;
    return `${name}${sep}[secret removed]`;
  });
  return { text: out, count };
}

export function pickAgent(pref: AgentPref, available: AgentName[]): { agent: AgentName | null; fellBack: boolean } {
  if (pref !== 'auto' && available.includes(pref)) return { agent: pref, fellBack: false };
  const first = AGENT_ORDER.find((a) => available.includes(a)) ?? null;
  return { agent: first, fellBack: pref !== 'auto' && first !== null };
}

function exec(cmd: string, args: string[], input: string | null, cwd: string, timeoutMs: number, signal?: AbortSignal, maxStdout = MAX_OUTPUT * 4) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    // shell is needed on Windows for .cmd shims. All args are fixed strings, never user text.
    // A single quoted command line avoids Node's warning about args with shell:true.
    const quote = (a: string) => (/^[\w./:\\=,-]+$/.test(a) ? a : `"${a.replace(/"/g, '')}"`);
    const win = process.platform === 'win32';
    const child = win
      ? spawn([cmd, ...args].map(quote).join(' '), [], { cwd, shell: true, windowsHide: true })
      : spawn(cmd, args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let finished = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (code: number | null, fallbackErr = '') => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      signal?.removeEventListener('abort', kill);
      resolve({ code, stdout, stderr: stderr || fallbackErr, timedOut });
    };
    function kill(): void {
      if (finished) return;
      if (win && child.pid !== undefined) {
        // child.kill() would end only cmd.exe; the agent under it would keep running and keep the
        // output pipes open. taskkill /T ends the whole tree.
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
        } catch {
          /* fall back to child.kill below */
        }
      }
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      // Never wait forever on a process that ignores the kill: settle shortly after asking it to stop.
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, 'stopped');
      }, KILL_GRACE_MS);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < maxStdout) stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString();
    });
    child.on('error', () => finish(null, 'could not start'));
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {});
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Exported for tests: runs a command with the same timeout and kill handling as the agents. */
export const execForTest = exec;

export const realAgentRunner: AgentRunner = {
  async detect() {
    const found: AgentName[] = [];
    await Promise.all(
      AGENT_ORDER.map(async (a) => {
        const r = await exec(a, ['--version'], null, process.cwd(), 8000);
        if (r.code === 0) found.push(a);
      }),
    );
    return AGENT_ORDER.filter((a) => found.includes(a));
  },

  async answer(agent, req, cwd, opts = {}) {
    const first = await answerOnce(agent, req, cwd, opts);
    // The agent may no longer have that session (another window, cleared history): start fresh. The request
    // carries the earlier turns, so nothing is lost.
    if (!first.ok && req.session && !opts.signal?.aborted && !/took too long/.test(first.text)) {
      return answerOnce(agent, { ...req, session: null }, cwd, opts);
    }
    return first;
  },

  async run(agent, question, cwd, opts = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'crewai-'));
    const outFile = join(dir, 'answer.txt');
    try {
      const { cmd, args } = buildCommand(agent, outFile);
      const r = await exec(cmd, args, WRAP(question), cwd, opts.timeoutMs ?? 120_000, opts.signal);
      if (r.timedOut) return { ok: false, text: 'The agent took too long and was stopped.', agent, isolation: 'best-effort' };
      return interpretRun(agent, r.code, r.stdout, r.stderr, agent === 'codex' ? readOptional(outFile) : '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
};

/** Tools a Codex answer run must not have: plugins, apps, computer and browser use, and every MCP server. */
let codexLock: { at: number; args: string[] } | null = null;
export async function codexLockdown(): Promise<string[]> {
  if (codexLock && Date.now() - codexLock.at < 5 * 60_000) return codexLock.args;
  const args: string[] = [];
  // Only switch off features this Codex knows, so an older version does not refuse to start.
  const feats = await exec('codex', ['features', 'list'], null, process.cwd(), 10_000);
  if (feats.code === 0) {
    for (const f of ['plugins', 'apps', 'computer_use', 'browser_use']) {
      if (new RegExp(`^${f}\\s`, 'm').test(feats.stdout)) args.push('--disable', f);
    }
  }
  // MCP servers from the person's Codex config, switched off by name for this run only.
  const mcp = await exec('codex', [...args, 'mcp', 'list', '--json'], null, process.cwd(), 10_000, undefined, 400_000);
  if (mcp.code === 0) {
    try {
      const j = JSON.parse(mcp.stdout) as unknown;
      const list = (Array.isArray(j) ? j : ((j as { servers?: unknown[] }).servers ?? Object.values(j as object))) as { name?: string; enabled?: boolean }[];
      for (const srv of list) {
        if (srv.name && srv.enabled !== false && /^[A-Za-z0-9_-]+$/.test(srv.name)) args.push('-c', `mcp_servers.${srv.name}.enabled=false`);
      }
    } catch {
      /* unreadable list: run with the features switched off only */
    }
  }
  codexLock = { at: Date.now(), args };
  return args;
}

async function answerOnce(agent: AgentName, req: AnswerRun, cwd: string, opts: { signal?: AbortSignal; timeoutMs?: number }): Promise<AnswerResult> {
  const dir = mkdtempSync(join(tmpdir(), 'crewai-'));
  const outFile = join(dir, 'answer.json');
  const schemaFile = join(dir, 'answer.schema.json');
  const instrFile = join(dir, 'instructions.md');
  const timeout = opts.timeoutMs ?? 240_000;
  const fail = (text: string): AnswerResult => ({ ok: false, text, agent, isolation: 'best-effort', sessionId: '', parsed: null, resumed: !!req.session });
  try {
    if (agent === 'codex') {
      writeFileSync(schemaFile, ANSWER_SCHEMA);
      const lock = await codexLockdown();
      const resume = req.session?.id ?? '';
      const args = resume
        ? ['exec', 'resume', '--skip-git-repo-check', '--json', '--output-schema', schemaFile, '-o', outFile, ...lock, '-c', 'sandbox_mode=read-only', resume, '-']
        : ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never', '--json', '--output-schema', schemaFile, '-o', outFile, ...lock, '-'];
      const r = await exec('codex', args, `${req.instructions}\n\n---\n\n${req.request}`, cwd, timeout, opts.signal, 400_000);
      if (r.timedOut) return fail('The agent took too long and was stopped.');
      const base = interpretRun(agent, r.code, '', r.stderr, readOptional(outFile));
      if (!base.ok) return fail(base.text);
      const sid = /"(?:thread_id|session_id|conversation_id)"\s*:\s*"([0-9a-zA-Z-]{8,})"/.exec(r.stdout)?.[1] ?? resume;
      const parsed = parseAnswer(readOptional(outFile));
      return { ...base, text: parsed?.answer ?? base.text, sessionId: sid, parsed, resumed: !!resume };
    }
    writeFileSync(instrFile, req.instructions);
    const sid = req.session?.id ?? randomUUID();
    const args = [
      '-p', '--permission-mode', 'default', '--allowedTools', 'Read,Grep,Glob', '--disallowedTools', CLAUDE_DENY,
      '--output-format', 'json', '--strict-mcp-config', '--disable-slash-commands', '--append-system-prompt-file', instrFile,
      ...(req.session ? ['--resume', sid] : ['--session-id', sid]),
    ];
    const r = await exec('claude', args, req.request, cwd, timeout, opts.signal, 400_000);
    if (r.timedOut) return fail('The agent took too long and was stopped.');
    let text = r.stdout;
    let session = sid;
    try {
      const j = JSON.parse(r.stdout) as { result?: string; is_error?: boolean; session_id?: string };
      if (j.is_error || typeof j.result !== 'string') return fail(interpretRun(agent, 1, '', j.result ?? r.stderr).text);
      text = j.result;
      session = j.session_id ?? sid;
    } catch {
      /* not JSON: judge the raw output */
    }
    const base = interpretRun(agent, r.code, text, r.stderr);
    if (!base.ok) return fail(base.text);
    const parsed = parseAnswer(text);
    return { ...base, text: parsed?.answer ?? base.text, sessionId: session, parsed, resumed: !!req.session };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readOptional(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Decides whether a finished agent run produced an answer. A non-zero exit is a failure even if
 * something was printed (usually an error or usage text), unless Codex wrote its answer file.
 */
export function interpretRun(agent: AgentName, code: number | null, stdout: string, stderr: string, answerFile = ''): AgentResult {
  if (answerFile.trim()) return { ok: true, text: truncate(answerFile), agent, isolation: 'best-effort' };
  if (code === 0 && stdout.trim()) return { ok: true, text: truncate(stdout), agent, isolation: 'best-effort' };
  const detail = (stderr || stdout).replace(/\s+/g, ' ').trim().slice(0, 160);
  const base = code === 0 ? `The ${agent} agent gave no answer.` : `The ${agent} agent couldn't answer. Is it signed in?`;
  return { ok: false, text: detail ? `${base} (${detail})` : base, agent, isolation: 'best-effort' };
}

/** Scripted runner for tests and demos. */
export function fakeRunner(
  available: AgentName[],
  answer: (q: string, agent: AgentName) => string,
): AgentRunner & { calls: string[]; answers: AnswerRun[] } {
  const calls: string[] = [];
  const answers: AnswerRun[] = [];
  let n = 0;
  return {
    calls,
    answers,
    async detect() {
      return available;
    },
    async run(agent, question) {
      calls.push(question);
      return { ok: true, text: answer(question, agent), agent, isolation: 'best-effort' };
    },
    // Answers through the harness; a reply that is JSON is parsed like a real agent's.
    async answer(agent, req) {
      calls.push(req.question);
      answers.push(req);
      const text = answer(req.question, agent);
      const parsed = parseAnswer(text);
      return {
        ok: true, text: parsed?.answer ?? text, agent, isolation: 'best-effort',
        sessionId: req.session?.id ?? `fake-session-${++n}`, parsed, resumed: !!req.session,
      };
    },
  };
}
