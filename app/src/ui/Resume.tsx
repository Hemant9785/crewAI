import { Box, Text } from 'ink';
import type { SessionSummary } from '../config.js';
import type { Engine } from '../engine.js';
import { clip, dayLabel } from '../format.js';
import { Header, Pill } from './chrome.js';
import { Select } from './Select.js';
import { theme } from './theme.js';
import { shortPath, useEngine } from './useEngine.js';

export function Resume({
  engine, sessions, folder, onPick, onNew,
}: {
  engine: Engine;
  sessions: SessionSummary[];
  folder: string;
  onPick: (id: string) => void;
  onNew: () => void;
}) {
  const s = useEngine(engine);
  const approvals = s.attention.filter((a) => a.type === 'consent').length;
  const myTasks = s.tasks.filter((t) => t.assigneeUid === s.me?.uid && t.status === 'todo').length;
  const answers = engine.unseenAnswers();
  const needs: string[] = [];
  if (approvals) needs.push(`${approvals} approval${approvals > 1 ? 's' : ''}`);
  if (myTasks) needs.push(`${myTasks} new task${myTasks > 1 ? 's' : ''}`);
  if (answers) needs.push(`${answers} new answer${answers > 1 ? 's' : ''} (shown in any chat you open)`);
  const total = approvals + myTasks + answers;

  return (
    <Box flexDirection="column" marginTop={1}>
      <Header team={s.team?.name} place={shortPath(folder)} />
      <Box flexDirection="column" marginTop={1} paddingLeft={1}>
        <Text bold>Welcome back{s.me ? `, ${s.me.name}` : ''}.</Text>
        {total > 0 ? (
          <Text wrap="wrap">
            <Pill color={theme.warn}>{total} NEED{total > 1 ? '' : 'S'} YOU</Pill>
            <Text color={theme.muted}>  {total} thing{total > 1 ? 's' : ''} need{total > 1 ? '' : 's'} you: </Text>{needs.join(' · ')}
          </Text>
        ) : (
          <Text color={theme.muted}>Nothing is waiting for you.</Text>
        )}
      </Box>
      <Box flexDirection="column" marginTop={1} paddingLeft={1}>
      <Text bold color={theme.muted}>RECENT CHATS IN THIS FOLDER</Text>
      <Select
        options={[
          ...sessions.map((x) => ({ label: `${dayLabel(x.updatedAt).padEnd(12)} ${clip(x.title, 44)}`, hint: `${x.count} msgs` })),
          { label: '+ Start a new chat' },
        ]}
        onSelect={(i) => (i < sessions.length ? onPick(sessions[i]!.id) : onNew())}
        hotkeys={{ n: onNew }}
        footer="↑↓ choose · enter resume · n new chat"
      />
      </Box>
    </Box>
  );
}
