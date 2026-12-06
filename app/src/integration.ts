// `crewai integration install|uninstall|status`: puts the crewai skill where coding agents look for skills, so
// Codex and Claude Code know how to drive crewai. Only files named crewai/SKILL.md that this program wrote are
// touched; a different skill that happens to sit in that folder is left alone.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type AgentName = 'codex' | 'claude';
export const AGENTS: readonly AgentName[] = ['codex', 'claude'];
const LABEL: Record<AgentName, string> = { codex: 'Codex', claude: 'Claude Code' };

/** Where each agent reads personal skills. Codex also still reads ~/.codex/skills, kept up to date when present. */
export function skillPaths(home: string, agent: AgentName): { main: string; legacy: string[] } {
  if (agent === 'codex') {
    return { main: join(home, '.agents', 'skills', 'crewai', 'SKILL.md'), legacy: [join(home, '.codex', 'skills', 'crewai', 'SKILL.md')] };
  }
  return { main: join(home, '.claude', 'skills', 'crewai', 'SKILL.md'), legacy: [] };
}

/** A skill file is ours when its frontmatter names the crewai skill and carries our version marker. */
export function isOurSkill(text: string): boolean {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  return /^name:\s*crewai\s*$/m.test(front) && /crewai-skill-version:\s*\d+/.test(front);
}

export const skillVersionOf = (text: string): number => Number(/crewai-skill-version:\s*(\d+)/.exec(text)?.[1] ?? 0);

export type FileState = 'installed' | 'updated' | 'unchanged' | 'removed' | 'missing' | 'foreign' | 'outdated' | 'current';
export interface FileResult {
  agent: AgentName;
  label: string;
  path: string;
  state: FileState;
  version?: number;
}

const read = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/** Writes (or refreshes) the skill for the chosen agents. */
export function installSkill(home: string, agents: readonly AgentName[], text: string): FileResult[] {
  const out: FileResult[] = [];
  for (const agent of agents) {
    const { main, legacy } = skillPaths(home, agent);
    for (const path of [main, ...legacy]) {
      const now = read(path);
      // Old locations are refreshed only when crewai already put a copy there, so the agent never sees two versions.
      if (path !== main && now === null) continue;
      if (now !== null && !isOurSkill(now)) {
        out.push({ agent, label: LABEL[agent], path, state: 'foreign' });
        continue;
      }
      if (now === text) {
        out.push({ agent, label: LABEL[agent], path, state: 'unchanged', version: skillVersionOf(text) });
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      out.push({ agent, label: LABEL[agent], path, state: now === null ? 'installed' : 'updated', version: skillVersionOf(text) });
    }
  }
  return out;
}

/** Removes the skill this program wrote; anything else is left. */
export function uninstallSkill(home: string, agents: readonly AgentName[]): FileResult[] {
  const out: FileResult[] = [];
  for (const agent of agents) {
    const { main, legacy } = skillPaths(home, agent);
    for (const path of [main, ...legacy]) {
      const now = read(path);
      if (now === null) {
        if (path === main) out.push({ agent, label: LABEL[agent], path, state: 'missing' });
        continue;
      }
      if (!isOurSkill(now)) {
        out.push({ agent, label: LABEL[agent], path, state: 'foreign' });
        continue;
      }
      rmSync(path);
      const dir = dirname(path);
      try {
        if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
      } catch {
        /* the folder stays; harmless */
      }
      out.push({ agent, label: LABEL[agent], path, state: 'removed' });
    }
  }
  return out;
}

/** What is installed now, compared with the skill this program carries. */
export function skillStatus(home: string, agents: readonly AgentName[], text: string): FileResult[] {
  const want = skillVersionOf(text);
  const out: FileResult[] = [];
  for (const agent of agents) {
    const { main, legacy } = skillPaths(home, agent);
    for (const path of [main, ...legacy]) {
      const now = read(path);
      if (now === null) {
        if (path === main) out.push({ agent, label: LABEL[agent], path, state: 'missing' });
        continue;
      }
      if (!isOurSkill(now)) out.push({ agent, label: LABEL[agent], path, state: 'foreign' });
      else out.push({ agent, label: LABEL[agent], path, state: now === text ? 'current' : 'outdated', version: skillVersionOf(now) || want });
    }
  }
  return out;
}

export const INTEGRATION_USAGE = 'crewai integration install|uninstall|status [--codex] [--claude] [--json]';

const SAY: Record<FileState, string> = {
  installed: 'installed',
  updated: 'updated',
  unchanged: 'already up to date',
  removed: 'removed',
  missing: 'not installed',
  foreign: 'left alone: another skill named crewai is there',
  outdated: 'installed, older than this crewai (run crewai integration install)',
  current: 'installed and up to date',
};

/** Runs `crewai integration …`. Returns the exit code, the plain text and the JSON result. */
export function runIntegration(args: string[], home: string, text: string): { code: number; text: string; json: unknown } {
  const words = args.filter((a) => !a.startsWith('--'));
  const action = words[1] ?? 'status';
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const unknown = [...flags].filter((f) => !['--codex', '--claude', '--json'].includes(f));
  if (!['install', 'uninstall', 'status'].includes(action) || words.length > 2 || unknown.length) {
    const message = `Usage: ${INTEGRATION_USAGE}`;
    return { code: 2, text: message, json: { ok: false, error: 'usage', message } };
  }
  const picked = AGENTS.filter((a) => flags.has(`--${a}`));
  const agents = picked.length ? picked : AGENTS;
  const files = action === 'install' ? installSkill(home, agents, text) : action === 'uninstall' ? uninstallSkill(home, agents) : skillStatus(home, agents, text);
  const lines = files.map((f) => `${f.label}: ${SAY[f.state]} (${f.path})`);
  if (action === 'install' && files.some((f) => f.state === 'installed' || f.state === 'updated')) {
    lines.push('Start a new Codex or Claude Code session, then ask it to "check my crewai inbox".');
  }
  const blocked = files.some((f) => f.state === 'foreign');
  return { code: blocked && action !== 'status' ? 1 : 0, text: lines.join('\n'), json: { ok: !blocked || action === 'status', action, files } };
}
