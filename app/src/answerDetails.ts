import { LIMITS, type AnswerDetails, type AnswerRepo, type AnswerSource } from './types.js';

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const strings = (v: unknown, count: number, max: number): string[] =>
  Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean).slice(0, count) : [];

/** A source path must stay inside the repository: relative, no "..", no drive letters. */
export function safeSourcePath(p: string): string {
  const s = p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.split('/').includes('..') || s.startsWith('~')) return '';
  return s.slice(0, LIMITS.sourcePath);
}

function repo(v: unknown): AnswerRepo | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const name = str(r.name, 100);
  if (!name) return null;
  const dirty = typeof r.dirty === 'number' && Number.isFinite(r.dirty) ? Math.max(-1, Math.min(100000, Math.trunc(r.dirty))) : -1;
  return { name, branch: str(r.branch, 100), commit: str(r.commit, 40), dirty };
}

/** Any input (the agent's JSON, a stored record) as bounded answer details. */
export function boundDetails(v: unknown): AnswerDetails {
  const d = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const sources: AnswerSource[] = Array.isArray(d.sources)
    ? d.sources
      .map((x) => {
        const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
        return { path: safeSourcePath(str(o.path, LIMITS.sourcePath * 2)), lines: str(o.lines, LIMITS.sourceLines), why: str(o.why, LIMITS.sourceWhy) };
      })
      .filter((x) => x.path)
      .slice(0, LIMITS.sources)
    : [];
  const c = d.confidence;
  return {
    sources,
    confidence: c === 'high' || c === 'medium' || c === 'low' ? c : '',
    notFound: strings(d.notFound, LIMITS.notes, LIMITS.note),
    followUps: strings(d.followUps, LIMITS.followUps, LIMITS.followUp),
    refusals: strings(d.refusals, LIMITS.notes, LIMITS.note),
    repo: repo(d.repo),
  };
}

/** "routes/orders.ts:42-60" */
export const sourceLabel = (s: AnswerSource): string => (s.lines ? `${s.path}:${s.lines}` : s.path);

/** "main @ a1b2c3d · 2 uncommitted files" */
export function repoLabel(r: AnswerRepo | null): string {
  if (!r) return '';
  const at = r.branch || r.commit ? ` · ${[r.branch, r.commit].filter(Boolean).join(' @ ')}` : '';
  const dirty = r.dirty > 0 ? ` · ${r.dirty} uncommitted file${r.dirty === 1 ? '' : 's'}` : '';
  return `${r.name}${at}${dirty}`;
}
