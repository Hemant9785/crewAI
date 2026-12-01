// Arguments of the non-interactive `crewai <command>` form, used by coding agents (and scripts).

/** First words that select the command form. Bare `crewai` still opens the chat window. */
export const CLI_COMMANDS = [
  'status', 'team', 'teams', 'invite', 'task', 'tasks', 'broadcast', 'read', 'more', 'requests', 'request', 'followup',
  'review', 'threads', 'thread', 'feed', 'inbox', 'approve', 'decline', 'plan',
] as const;

export interface CliFlags {
  json: boolean;
  yes: boolean;
  all: boolean;
  open: boolean;
  once: boolean;
  for7: boolean;
  here: boolean;
  team?: string;
  as?: string;
  wait?: number;
  reply?: string;
  verdict?: 'approved' | 'changes' | 'comment';
  via?: string;
  /** `read --followup <id>`: the answered question this one follows up. */
  followup?: string;
}

export interface CliArgs {
  words: string[];
  flags: CliFlags;
}

const VALUE_FLAGS = new Set(['team', 'as', 'wait', 'reply', 'verdict', 'via', 'followup']);
const BOOL_FLAGS: Record<string, keyof CliFlags> = {
  json: 'json', yes: 'yes', all: 'all', open: 'open', once: 'once', 'for-7-days': 'for7', here: 'here',
};

export function isCliCommand(first: string | undefined): boolean {
  return !!first && (CLI_COMMANDS as readonly string[]).includes(first);
}

/** Splits words from flags. `--` ends flags, so text may start with "--". */
export function parseCliArgs(argv: string[]): CliArgs | { error: string } {
  const flags: CliFlags = { json: false, yes: false, all: false, open: false, once: false, for7: false, here: false };
  const words: string[] = [];
  let rest = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (rest || !a.startsWith('--')) {
      words.push(a);
      continue;
    }
    if (a === '--') {
      rest = true;
      continue;
    }
    const eq = a.indexOf('=');
    const name = (eq > 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase();
    if (BOOL_FLAGS[name]) {
      if (eq > 0) return { error: `--${name} takes no value.` };
      (flags as unknown as Record<string, boolean>)[BOOL_FLAGS[name]] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) return { error: `Unknown option --${name}.` };
    const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined || value === '') return { error: `--${name} needs a value.` };
    if (name === 'wait') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 600) return { error: '--wait is a number of seconds from 0 to 600.' };
      flags.wait = n;
    } else if (name === 'verdict') {
      if (value !== 'approved' && value !== 'changes' && value !== 'comment') return { error: '--verdict is approved, changes or comment.' };
      flags.verdict = value;
    } else if (name === 'team') flags.team = value;
    else if (name === 'as') flags.as = value;
    else if (name === 'reply') flags.reply = value;
    else if (name === 'followup') flags.followup = value.replace(/^req:/, '').trim();
    else flags.via = value.slice(0, 40);
  }
  if (flags.once && flags.for7) return { error: 'Choose --once or --for-7-days, not both.' };
  return { words, flags };
}

/** Who is running the command, for "via Claude Code" labels in the chat. */
export function detectVia(env: Record<string, string | undefined>, flag?: string): string {
  if (flag) return flag;
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE_ENTRYPOINT) return 'Claude Code';
  if (Object.keys(env).some((k) => k.startsWith('CODEX_') && k !== 'CODEX_HOME')) return 'Codex';
  return 'the crewai command';
}
