import type { Entry } from '../config.js';
import { hhmm } from '../format.js';
import { wrap } from './textlayout.js';
import { GLYPHS, initials, personColor, theme } from './theme.js';

export interface Seg {
  t: string;
  color?: string;
  /** Background colour (badges). */
  bg?: string;
  bold?: boolean;
  dim?: boolean;
}
export type Line = Seg[];

/** Badge (4 columns) plus a gap. Message bodies line up under the speaker's name. */
export const INDENT = 6;
/** Event rows (tasks, notes) start here, under the badge. */
const EVENT = 4;
const TIME_W = 5;
/** Messages from the same speaker within this long are grouped under one header. */
const GROUP_MS = 5 * 60_000;

export function dayName(ms: number, now: number): string {
  const d = new Date(ms);
  if (d.toDateString() === new Date(now).toDateString()) return 'Today';
  if (d.toDateString() === new Date(now - 86_400_000).toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

const BLANK: Line = [{ t: '' }];
const pad = (n: number): Seg => ({ t: ' '.repeat(Math.max(0, n)) });
const len = (l: Line) => l.reduce((n, s) => n + s.t.length, 0);

/** A centred rule with the day in it: ──── Today ────. */
function dayRule(day: string, width: number): Line {
  const label = ` ${day} `;
  const side = Math.max(2, Math.floor((width - label.length) / 2));
  return [{ t: '─'.repeat(side), color: theme.border }, { t: label, color: theme.muted, bold: true }, { t: '─'.repeat(side), color: theme.border }];
}

/** Puts `right` at the far end of the line when it fits, or right after the text when it does not. */
function withRight(line: Line, right: Seg, width: number): Line {
  const gap = width - len(line) - right.t.length;
  return [...line, pad(Math.max(2, gap)), right];
}

interface Speaker {
  badge: string;
  bg: string;
  name: string;
  color: string;
  tag?: Seg;
}

function speaker(e: Entry, meName: string): Speaker | null {
  switch (e.kind) {
    case 'you':
      return { badge: initials(meName || 'you'), bg: theme.brand, name: 'you', color: theme.brand };
    case 'agent':
      return { badge: `${GLYPHS.agent} `, bg: theme.brand, name: e.who, color: theme.brand };
    case 'broadcast':
      return { badge: initials(e.who), bg: personColor(e.who), name: e.who, color: personColor(e.who), tag: { t: 'broadcast', color: theme.warn } };
    default:
      return null;
  }
}

/**
 * Turns the chat log into display lines for a given width. Messages get a coloured badge, the speaker
 * and a right-aligned time, with the body indented under the name; consecutive messages from the same
 * speaker are grouped. Tasks, conversations and notes are one compact row each. Days are separated by a rule.
 */
export function buildFeed(entries: Entry[], width: number, now: number, meName = ''): Line[] {
  const body = Math.max(8, width - INDENT);
  const eventW = Math.max(8, width - EVENT - TIME_W - 2);
  const out: Line[] = [];
  const blankBefore = () => {
    if (out.length && out[out.length - 1] !== BLANK) out.push(BLANK);
  };
  let day = '';
  let prev: Entry | null = null;
  for (const e of entries) {
    const d = dayName(e.at, now);
    if (d !== day) {
      day = d;
      prev = null;
      blankBefore();
      out.push(dayRule(d, width));
      out.push(BLANK);
    }
    const time: Seg = { t: hhmm(e.at), color: theme.muted };
    const who = speaker(e, meName);

    if (who) {
      const grouped = !!prev && prev.kind === e.kind && prev.who === e.who && e.at - prev.at < GROUP_MS && e.kind !== 'agent';
      if (!grouped) {
        blankBefore();
        const head: Line = [
          { t: ` ${who.badge} `, bg: who.bg, color: theme.onPill, bold: true },
          pad(2),
          { t: who.name, color: who.color, bold: true },
          ...(who.tag ? [pad(1), who.tag] : []),
        ];
        out.push(withRight(head, time, width));
      }
      if (e.kind === 'agent') {
        // Answers read as a quote under the agent, with where they came from underneath.
        for (const l of wrap(e.text, body - 2)) out.push([pad(INDENT - 2), { t: '│ ', color: theme.brand }, { t: l }]);
        if (e.meta) for (const l of wrap(`↳ ${e.meta}`, body)) out.push([pad(INDENT), { t: l, color: theme.muted }]);
      } else {
        for (const l of wrap(e.text, body)) out.push([pad(INDENT), { t: l }]);
      }
      prev = e;
      continue;
    }

    // Compact rows: a glyph under the badge, the text, and the time at the far right of the first line.
    const glyph: Seg = e.kind === 'task'
      ? { t: '▸ ', color: theme.info }
      : e.kind === 'thread'
        ? { t: `${GLYPHS.mail} `, color: theme.focus }
        : { t: '· ', color: theme.muted };
    const textColor = e.kind === 'thread' ? theme.focus : e.kind === 'task' ? undefined : theme.muted;
    if (prev && speaker(prev, meName)) blankBefore();
    wrap(e.text, eventW).forEach((l, i) => {
      if (i === 0) out.push(withRight([pad(EVENT - 2), glyph, { t: l, color: textColor }], time, width));
      else out.push([pad(EVENT), { t: l, color: textColor }]);
    });
    prev = e;
  }
  return out;
}
