import { Box, Text, useInput } from 'ink';
import { StatusBar } from './chrome.js';
import { GLYPHS, theme } from './theme.js';
import { useLive } from './useLive.js';

export interface SelectOption {
  label: string;
  hint?: string;
}

export function Select({
  options, onSelect, hotkeys, footer,
}: {
  options: SelectOption[];
  onSelect: (index: number) => void;
  hotkeys?: Record<string, () => void>;
  footer?: string;
}) {
  const [live, update] = useLive({ i: 0 });
  useInput((input, key) => {
    const { i } = live();
    if (key.upArrow) update({ i: (i + options.length - 1) % options.length });
    else if (key.downArrow) update({ i: (i + 1) % options.length });
    else if (key.return) onSelect(i);
    else if (input && hotkeys?.[input]) hotkeys[input]!();
  });
  const { i } = live();
  return (
    <Box flexDirection="column">
      {options.map((o, n) => (
        <Text key={`${n}-${o.label}`} wrap="truncate-end">
          {n === i ? <Text color={theme.focus}>{GLYPHS.pointer} </Text> : '  '}
          <Text color={n === i ? theme.focus : undefined} bold={n === i}>{o.label}</Text>
          {o.hint ? <Text color={theme.muted}>{`   ${o.hint}`}</Text> : null}
        </Text>
      ))}
      {footer ? <Box marginTop={1}><StatusBar hint={footer} /></Box> : null}
    </Box>
  );
}
