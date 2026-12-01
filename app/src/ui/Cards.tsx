import { Box, Text } from 'ink';
import type { Attention } from '../engine.js';
import { clip } from '../format.js';
import type { AgentName } from '../types.js';
import { Pill } from './chrome.js';
import { GLYPHS, theme } from './theme.js';

export interface CardOption {
  label: string;
  run: () => void;
}

/** Buttons: the chosen one is filled, the rest are bracketed. */
function OptionRow({ options, selected, focused }: { options: CardOption[]; selected: number; focused: boolean }) {
  return (
    <Text wrap="wrap">
      {options.map((o, i) => (
        <Text key={o.label}>
          {i > 0 ? '  ' : ''}
          {focused && i === selected
            ? <Text backgroundColor={theme.focus} color={theme.onPill} bold> {o.label} </Text>
            : <Text color={focused ? theme.muted : undefined}>[{o.label}]</Text>}
        </Text>
      ))}
    </Text>
  );
}

/**
 * A question that needs the user. `bare` leaves off the border (for use inside a panel);
 * `narrow` uses the short copy that fits a side column.
 */
export function AttentionCard({
  item, options, selected, focused, agent, folder, bare = false, narrow = false,
}: {
  item: Attention; options: CardOption[]; selected: number; focused: boolean; agent: AgentName | null; folder: string;
  bare?: boolean; narrow?: boolean;
}) {
  const r = item.request;
  const frame = bare ? {} : ({ borderStyle: 'round', borderColor: theme.warn, paddingX: 1, marginTop: 1 } as const);
  const hint = focused ? (
    <Text color={theme.muted}>{narrow ? '← → pick · enter' : '← → pick an option, then enter (when the message box is empty)'}</Text>
  ) : null;

  if (item.type === 'consent') {
    return (
      <Box flexDirection="column" {...frame}>
        {narrow ? (
          <Text bold color={theme.warn} wrap="wrap">{r.askerName} {r.parentId ? 'follows up on your earlier answer' : 'asks about your project'}</Text>
        ) : (
          <Text wrap="wrap">
            <Pill color={theme.warn}>APPROVAL</Pill>
            <Text bold> {r.askerName} {r.parentId ? 'follows up on your earlier answer' : 'asks about your project'}</Text>
          </Text>
        )}
        <Box borderStyle="single" borderColor={theme.border} borderTop={false} borderRight={false} borderBottom={false} paddingLeft={1} marginY={narrow ? 0 : 1}>
          <Text wrap="wrap">"{clip(r.question, narrow ? 120 : 300)}"</Text>
        </Box>
        <Text color={theme.muted} wrap="wrap">
          {narrow
            ? `Your ${agent ?? 'agent'} answers from ${folder}. Limited protection: it can read this folder. Secrets are filtered, not perfectly.`
            : `Your ${agent ?? 'agent'} will answer from ${folder}. Limited protection: it can read any file in this folder. Only the answer is shared, and values that look like secrets are removed first, but that check is not perfect.`}
        </Text>
        <OptionRow options={options} selected={selected} focused={focused} />
        {hint}
      </Box>
    );
  }
  if (item.compact) {
    return (
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={theme.warn}>{GLYPHS.busy} </Text>Waiting for {r.targetName} <Text color={theme.muted}>(away) · "{clip(r.question, 50)}"</Text>
        </Text>
        <OptionRow options={options} selected={selected} focused={focused} />
      </Box>
    );
  }
  return (
    <Box flexDirection="column" {...frame}>
      <Text wrap="wrap">
        <Pill color={item.targetOnline ? theme.info : theme.muted}>{item.targetOnline ? 'SENT' : 'OFFLINE'}</Pill>
        <Text bold> {item.targetOnline ? `Waiting for ${r.targetName} to allow…` : `${r.targetName} is offline`}</Text>
      </Text>
      <Text color={theme.muted} wrap="wrap">"{clip(r.question, narrow ? 60 : 120)}" is saved{item.targetOnline ? '.' : ' and will reach them when they return.'}</Text>
      <OptionRow options={options} selected={selected} focused={focused} />
      {hint}
    </Box>
  );
}
