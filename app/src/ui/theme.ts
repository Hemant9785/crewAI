/**
 * One place for how crewai looks: colours, glyphs and per-person colours. Screens use these names, never
 * raw colours, so the whole product changes together. Hex colours fall back to the nearest colour on
 * terminals without true colour.
 */
export const theme = {
  /** The crewai mark and anything that is "ours" (your messages, agent answers). */
  brand: '#A78BFA',
  /** Keyboard focus and the thing Enter acts on. */
  focus: '#22D3EE',
  /** Panel edges when not focused. */
  border: '#52525B',
  /** Secondary text. Use with dimColor-free Text so it stays readable on light terminals. */
  muted: 'gray',
  success: '#34D399',
  warn: '#FBBF24',
  danger: '#F87171',
  info: '#60A5FA',
  /** Text drawn on a coloured pill. */
  onPill: 'black',
} as const;

/** Colours used to tell teammates apart. Chosen to stay distinct from the status colours above. */
const PEOPLE = ['#F472B6', '#FB923C', '#FACC15', '#4ADE80', '#2DD4BF', '#38BDF8', '#818CF8', '#E879F9'] as const;

/** A stable colour for a person, from their name. */
export function personColor(name: string): string {
  let h = 0;
  for (const ch of name.toLowerCase()) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return PEOPLE[h % PEOPLE.length]!;
}

/** Two letters for a person's badge: "Hemant" → "HE", "ravi.k" → "RK", "q" → "Q ". */
export function initials(name: string): string {
  const parts = name.split(/[\s._-]+/).filter(Boolean);
  const two = parts.length > 1 ? parts[0]![0]! + parts[1]![0]! : (parts[0] ?? '?').slice(0, 2);
  return two.toUpperCase().padEnd(2);
}

export const GLYPHS = {
  brand: '◆',
  online: '●',
  offline: '○',
  prompt: '❯',
  pointer: '›',
  agent: '✦',
  mail: '✉',
  review: '⎇',
  busy: '◌',
  ok: '✓',
  error: '✗',
} as const;
