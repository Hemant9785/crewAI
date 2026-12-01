import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, parse, resolve } from 'node:path';
import { boundDetails } from './answerDetails.js';
import { ANSWER_TEXT } from './answerText.js';
import type { AnswerDetails, AnswerRepo } from './types.js';

/*
 * The answering harness: what a coding agent is told when it answers a teammate's question on this laptop.
 * Trusted context (who, which repository, the policy, the owner's notes) goes into the instructions; the teammate's
 * words go into a separate, fenced request that the instructions call untrusted.
 */

export interface AnswerPolicy {
  maxWords: number;
  /** 'none': describe code only; 'short': quotes of at most maxQuoteLines lines. */
  codeQuotes: 'none' | 'short';
  maxQuoteLines: number;
  denyPaths: string[];
}

export const DEFAULT_POLICY: AnswerPolicy = {
  maxWords: 300,
  codeQuotes: 'short',
  maxQuoteLines: 15,
  denyPaths: ['.env', '.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/id_rsa*', '**/id_ed25519*', '**/secrets/**', '**/*credentials*', '**/*.tfstate'],
};

export interface HarnessInput {
  ownerName: string;
  teamName: string;
  askerName: string;
  askerRole: string;
  /** How the owner allowed it, in words: "allowed once", "allowed Asha for 7 days", … */
  approval: string;
  repo: AnswerRepo;
  isGitRepo: boolean;
  ownerNotes: string;
  policy: AnswerPolicy;
  /** Earlier turns of this conversation, oldest first. */
  history: { question: string; answer: string }[];
  question: string;
}

/** The teammate's text can never close or open a fence. */
export const fence = (s: string) => s.replace(/<<</g, '‹‹‹').replace(/>>>/g, '›››');

export function buildAnswerPrompt(h: HarnessInput): { instructions: string; request: string } {
  const repoLine = h.isGitRepo
    ? `\`${h.repo.name}\`, branch \`${h.repo.branch || 'unknown'}\` at commit \`${h.repo.commit || 'unknown'}\`${h.repo.dirty > 0 ? `, with ${h.repo.dirty} uncommitted file${h.repo.dirty === 1 ? '' : 's'}` : ''}`
    : `\`${h.repo.name}\` (not a Git repository)`;
  const notes = h.ownerNotes.trim()
    ? h.ownerNotes.trim().split('\n').map((l) => `  > ${l}`).join('\n')
    : '  (none)';
  const quoteRule = h.policy.codeQuotes === 'none'
    ? 'Do not quote code at all.'
    : `Quote code only when it is the clearest answer: at most ${h.policy.maxQuoteLines} lines per quote, only the lines that answer the question.`;
  const values: Record<string, string> = {
    ownerName: h.ownerName,
    teamName: h.teamName,
    approval: h.approval,
    repo: repoLine,
    askerName: h.askerName,
    askerRole: h.askerRole,
    maxWords: String(h.policy.maxWords),
    codeQuotes: h.policy.codeQuotes === 'none' ? 'none' : `short quotes only (at most ${h.policy.maxQuoteLines} lines)`,
    denyPaths: h.policy.denyPaths.map((p) => `\`${p}\``).join(', ') || 'none',
    ownerNotes: notes,
    quoteRule,
  };
  const instructions = ANSWER_TEXT.replace(/\{\{(\w+)\}\}/g, (m, k: string) => values[k] ?? m);
  const conversation = h.history.length
    ? h.history.map((t, i) => `Earlier question ${i + 1}: ${fence(t.question)}\nYour earlier answer ${i + 1}: ${fence(t.answer)}`).join('\n\n')
    : '(this is the first question)';
  const request = `<<<CONVERSATION\n${conversation}\nCONVERSATION>>>\n\n<<<QUESTION\n${fence(h.question)}\nQUESTION>>>\n\nReply with the JSON object only.\n`;
  return { instructions, request };
}

// ───────────────────────── facts about the folder, computed by crewai rather than by the agent

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolveOut) => {
    execFile('git', args, { cwd, timeout: 4000, windowsHide: true }, (err, stdout) => resolveOut(err ? null : String(stdout)));
  });
}

/** Branch, commit and number of changed tracked files, from one `git status` (one process is noticeably faster on Windows). */
export async function repoFacts(folder: string): Promise<{ repo: AnswerRepo; isGitRepo: boolean }> {
  const name = basename(resolve(folder)) || folder;
  const out = await git(folder, ['status', '--porcelain=v2', '--branch', '--untracked-files=no']);
  if (out === null) return { repo: { name, branch: '', commit: '', dirty: -1 }, isGitRepo: false };
  const lines = out.split('\n');
  const header = (key: string) => lines.find((l) => l.startsWith(`# branch.${key} `))?.slice(`# branch.${key} `.length).trim() ?? '';
  const oid = header('oid');
  const head = header('head');
  return {
    repo: {
      name,
      branch: head === '(detached)' ? 'detached' : head.slice(0, 100),
      commit: /^[0-9a-f]{7,}$/.test(oid) ? oid.slice(0, 7) : '',
      dirty: lines.filter((l) => l && !l.startsWith('#')).length,
    },
    isGitRepo: true,
  };
}

/** Notes from the repository's owners for answering agents: `.crewai/answer.md`, at most 4000 characters. */
export function ownerNotes(folder: string): string {
  const file = join(folder, '.crewai', 'answer.md');
  try {
    return existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n').slice(0, 4000) : '';
  } catch {
    return '';
  }
}

/** Answering from a home folder or a drive root would let the agent read everything the person owns. */
export function unsafeAnswerFolder(folder: string, home = homedir()): boolean {
  const f = resolve(folder).replace(/[\\/]+$/, '').toLowerCase();
  const h = resolve(home).replace(/[\\/]+$/, '').toLowerCase();
  const root = parse(resolve(folder)).root.replace(/[\\/]+$/, '').toLowerCase();
  return f === h || f === root;
}

// ───────────────────────── the agent's reply

export interface ParsedAnswer {
  answer: string;
  details: AnswerDetails;
}

/** The JSON object the harness asks for, if the reply contains one. */
export function parseAnswer(raw: string): ParsedAnswer | null {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const o = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    if (typeof o.answer !== 'string' || !o.answer.trim()) return null;
    return { answer: o.answer.trim(), details: boundDetails(o) };
  } catch {
    return null;
  }
}
