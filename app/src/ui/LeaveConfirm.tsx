import { Box, Text, useInput } from 'ink';
import { Pill } from './chrome.js';
import { Select } from './Select.js';
import { theme } from './theme.js';

/** Leaving cannot be undone, so Cancel comes first: a stray second Enter changes nothing. */
export function LeaveConfirm({
  team, owner, others, onCancel, onConfirm,
}: {
  team: string;
  owner: boolean;
  /** How many other people are in the team. */
  others: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useInput((_input, key) => {
    if (key.escape) onCancel();
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.danger} paddingX={1}>
      <Text>
        <Pill color={theme.danger}>{owner ? 'CLOSE TEAM' : 'LEAVE'}</Pill>
        <Text bold color={theme.danger}> {owner ? `Close ${team} for everyone?` : `Leave ${team}?`}</Text>
      </Text>
      {owner ? (
        <Box flexDirection="column" marginY={1}>
          <Text>You own this team, so leaving closes it. This cannot be undone.</Text>
          <Text>Other people in the team: {others}. They will see that it is no longer active.</Text>
          <Text>No one in the team, including you, can open its tasks, messages or questions again.</Text>
          <Text color={theme.muted}>The records are locked, not erased from the team server.</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginY={1}>
          <Text>You lose access to its tasks, messages and questions.</Text>
          <Text>To come back, you need a new invite code from a manager.</Text>
        </Box>
      )}
      <Select
        options={[{ label: 'Cancel' }, { label: owner ? 'Close the team for everyone' : 'Leave the team' }]}
        onSelect={(i) => (i === 1 ? onConfirm() : onCancel())}
        footer="↑↓ choose · enter confirm · esc cancel"
      />
    </Box>
  );
}
