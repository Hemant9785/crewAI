import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installSkill, isOurSkill, runIntegration, skillPaths, skillStatus, uninstallSkill } from './integration.js';
import { SKILL_TEXT, SKILL_VERSION } from './skillText.js';

const home = () => mkdtempSync(join(tmpdir(), 'crewai-int-'));
const OLD = SKILL_TEXT.replace(/crewai-skill-version:\s*\d+/, 'crewai-skill-version: 1');
const FOREIGN = '---\nname: crewai\ndescription: somebody else\'s skill\n---\nhello\n';

describe('crewai integration', () => {
  it('installs the skill where Codex and Claude Code read it, and reports it current', () => {
    const h = home();
    const r = runIntegration(['integration', 'install', '--json'], h, SKILL_TEXT);
    expect(r.code).toBe(0);
    for (const agent of ['codex', 'claude'] as const) expect(readFileSync(skillPaths(h, agent).main, 'utf8')).toBe(SKILL_TEXT);
    expect(skillPaths(h, 'codex').main).toBe(join(h, '.agents', 'skills', 'crewai', 'SKILL.md'));
    expect(skillPaths(h, 'claude').main).toBe(join(h, '.claude', 'skills', 'crewai', 'SKILL.md'));
    expect(skillStatus(h, ['codex', 'claude'], SKILL_TEXT).map((f) => f.state)).toEqual(['current', 'current']);
    // Running it again changes nothing.
    expect(installSkill(h, ['codex', 'claude'], SKILL_TEXT).map((f) => f.state)).toEqual(['unchanged', 'unchanged']);
  });

  it('installs for one agent only when asked', () => {
    const h = home();
    runIntegration(['integration', 'install', '--codex'], h, SKILL_TEXT);
    expect(existsSync(skillPaths(h, 'codex').main)).toBe(true);
    expect(existsSync(skillPaths(h, 'claude').main)).toBe(false);
  });

  it('refreshes an older copy, including one in the old ~/.codex/skills folder, but never creates the old one', () => {
    const h = home();
    const legacy = skillPaths(h, 'codex').legacy[0]!;
    mkdirSync(join(legacy, '..'), { recursive: true });
    writeFileSync(legacy, OLD);
    expect(skillStatus(h, ['codex'], SKILL_TEXT).find((f) => f.path === legacy)?.state).toBe('outdated');
    const states = installSkill(h, ['codex'], SKILL_TEXT).map((f) => [f.path, f.state]);
    expect(states).toEqual([[skillPaths(h, 'codex').main, 'installed'], [legacy, 'updated']]);
    expect(readFileSync(legacy, 'utf8')).toBe(SKILL_TEXT);
    const fresh = home();
    installSkill(fresh, ['codex'], SKILL_TEXT);
    expect(existsSync(skillPaths(fresh, 'codex').legacy[0]!)).toBe(false);
  });

  it('never overwrites or removes a different skill that sits in the crewai folder', () => {
    const h = home();
    const p = skillPaths(h, 'claude').main;
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, FOREIGN);
    const r = runIntegration(['integration', 'install', '--claude', '--json'], h, SKILL_TEXT);
    expect(r.code).toBe(1);
    expect(readFileSync(p, 'utf8')).toBe(FOREIGN);
    expect(uninstallSkill(h, ['claude'])[0]?.state).toBe('foreign');
    expect(readFileSync(p, 'utf8')).toBe(FOREIGN);
  });

  it('uninstalls only its own files and is fine when nothing is there', () => {
    const h = home();
    installSkill(h, ['codex', 'claude'], SKILL_TEXT);
    expect(uninstallSkill(h, ['codex', 'claude']).map((f) => f.state)).toEqual(['removed', 'removed']);
    expect(existsSync(skillPaths(h, 'codex').main)).toBe(false);
    expect(uninstallSkill(h, ['codex', 'claude']).map((f) => f.state)).toEqual(['missing', 'missing']);
  });

  it('refuses malformed commands without touching anything', () => {
    const h = home();
    for (const args of [['integration', 'instal'], ['integration', 'install', 'extra'], ['integration', 'install', '--cursor'], ['integration', 'install', '--yes']]) {
      const r = runIntegration(args, h, SKILL_TEXT);
      expect(r.code).toBe(2);
      expect(r.json).toMatchObject({ ok: false, error: 'usage' });
    }
    expect(existsSync(join(h, '.agents'))).toBe(false);
    expect(existsSync(join(h, '.claude'))).toBe(false);
  });

  it('recognises its own skill and nothing else', () => {
    expect(isOurSkill(SKILL_TEXT)).toBe(true);
    expect(isOurSkill(FOREIGN)).toBe(false);
    expect(isOurSkill('name: crewai\ncrewai-skill-version: 2\n')).toBe(false); // no frontmatter
    expect(isOurSkill('')).toBe(false);
  });
});

describe('the Codex plugin in this repository', () => {
  const root = new URL('../../', import.meta.url);
  const json = (p: string) => JSON.parse(readFileSync(new URL(p, root), 'utf8'));

  it('carries the same skill as the program, at the app version', () => {
    const md = readFileSync(new URL('plugins/crewai/skills/crewai/SKILL.md', root), 'utf8').replace(/\r\n/g, '\n');
    expect(md, 'run npm run skill:embed after editing SKILL.md').toBe(SKILL_TEXT);
    const manifest = json('plugins/crewai/.codex-plugin/plugin.json');
    expect(manifest.version).toBe(json('app/package.json').version);
    expect(manifest).toMatchObject({ name: 'crewai', skills: './skills/' });
    expect(SKILL_VERSION).toBeGreaterThan(0);
  });

  it('is listed in the marketplace with a path inside the repository', () => {
    const m = json('.agents/plugins/marketplace.json');
    const entry = m.plugins.find((p: { name: string }) => p.name === 'crewai');
    expect(entry.source).toEqual({ source: 'local', path: './plugins/crewai' });
    expect(entry.policy.installation).toBe('AVAILABLE');
    expect(typeof entry.category).toBe('string');
  });

  it('only names commands that the program has', () => {
    // The skill tells people to run `crewai integration install`; it must exist.
    expect(SKILL_TEXT).toContain('crewai integration install');
    expect(runIntegration(['integration', 'status'], home(), SKILL_TEXT).code).toBe(0);
  });
});
