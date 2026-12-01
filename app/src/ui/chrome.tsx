import { Box, Text } from 'ink';
import { Fragment, type ReactNode } from 'react';
import { GLYPHS, theme } from './theme.js';

/** A short label on a coloured background, for states and modes. */
export function Pill({ children, color, bold = true }: { children: ReactNode; color: string; bold?: boolean }) {
  return (
    <Text backgroundColor={color} color={theme.onPill} bold={bold}>
      {' '}{children}{' '}
    </Text>
  );
}

/** The crewai mark. */
export function Brand() {
  return <Pill color={theme.brand}>{GLYPHS.brand} crewai</Pill>;
}

/**
 * The top bar of every full screen: the mark, the team, where you are, and status on the right.
 * `section` names a screen other than the chat ("Tasks", "Conversations").
 */
export function Header({
  team, place, section, children,
}: { team?: string; place?: string; section?: string; children?: ReactNode }) {
  return (
    <Box justifyContent="space-between" flexShrink={0}>
      <Text wrap="truncate-end">
        <Brand />
        {team ? <Text bold>  {team}</Text> : null}
        {section ? <Text color={theme.focus}>  {GLYPHS.pointer} {section}</Text> : null}
        {place ? <Text color={theme.muted}>  {place}</Text> : null}
      </Text>
      {children ? <Box flexShrink={0} marginLeft={2}>{children}</Box> : null}
    </Box>
  );
}

/** Splits "↑↓ choose · enter open   esc back" into key and label pairs. */
export function parseHints(hint: string): { key: string; label: string }[] {
  return hint
    .split(/\s{3,}| · /)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const at = part.indexOf(' ');
      return at < 0 ? { key: part, label: '' } : { key: part.slice(0, at), label: part.slice(at + 1) };
    });
}

/** The bottom bar: which mode the keyboard is in, then the keys that work there. */
export function StatusBar({ mode, hint, right }: { mode?: string; hint: string; right?: ReactNode }) {
  const hints = parseHints(hint);
  return (
    <Box justifyContent="space-between" flexShrink={0}>
      <Text wrap="truncate-end">
        {mode ? <><Pill color={theme.focus}>{mode}</Pill><Text> </Text></> : <Text> </Text>}
        {hints.map((h, i) => (
          <Fragment key={`${i}-${h.key}`}>
            {i > 0 ? <Text color={theme.border}>  ·  </Text> : null}
            <Text bold>{h.key}</Text>
            {h.label ? <Text color={theme.muted}> {h.label}</Text> : null}
          </Fragment>
        ))}
      </Text>
      {right ? <Box flexShrink={0} marginLeft={2}>{right}</Box> : null}
    </Box>
  );
}
