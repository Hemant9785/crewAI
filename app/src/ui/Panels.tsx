import { Box, Text, type BoxProps } from 'ink';
import { useEffect, type ReactNode } from 'react';
import { clip, ago } from '../format.js';
import { isOnline, type Member, type Task } from '../types.js';
import type { Line } from './feed.js';
import { peek, buildRows, counts, indexOfTask, windowRows, FILTERS, type Row, type TaskFilter } from './tasklist.js';
import { GLYPHS, personColor, theme } from './theme.js';
import { useHeight } from './useTerminal.js';

/**
 * A framed area with its title set into the top edge: ╭─ Title ───── right ─╮.
 * `color` is the edge colour; pass theme.focus while the panel has the keyboard.
 */
export function Panel({
  title, right, color = theme.border, children, ...rest
}: { title: ReactNode; right?: ReactNode; color?: string; children?: ReactNode } & BoxProps) {
  const plain = color === theme.border;
  return (
    <Box flexDirection="column" overflow="hidden" {...rest}>
      <Box height={1} flexShrink={0}>
        <Text color={color}>╭─ </Text>
        <Box flexShrink={0}>
          <Text bold color={plain ? undefined : color}>{title}</Text>
        </Box>
        <Text> </Text>
        <Box flexGrow={1} flexShrink={1} flexBasis={0} height={1} overflow="hidden">
          <Text color={color}>{'─'.repeat(400)}</Text>
        </Box>
        {right ? (
          <Box flexShrink={0}>
            <Text> </Text>
            {right}
            <Text> </Text>
          </Box>
        ) : null}
        <Text color={color}>─╮</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} borderStyle="round" borderTop={false} borderColor={color} paddingX={1}>
        {children}
      </Box>
    </Box>
  );
}

export function LineText({ line }: { line: Line }) {
  if (line.length === 0 || (line.length === 1 && line[0]!.t === '')) return <Text> </Text>;
  return (
    <Text wrap="truncate-end">
      {line.map((s, i) => (
        <Text key={i} color={s.color} backgroundColor={s.bg} bold={s.bold} dimColor={s.dim}>{s.t}</Text>
      ))}
    </Text>
  );
}

// ───────────────────────── conversation

export function ConversationPanel({
  lines, scroll, onHeight, focusedColor = theme.border, ...rest
}: { lines: Line[]; scroll: number; onHeight: (h: number) => void; focusedColor?: string } & BoxProps) {
  const [ref, h] = useHeight(10);
  useEffect(() => onHeight(h), [h]);
  const end = Math.max(0, lines.length - scroll);
  const start = Math.max(0, end - h);
  const visible = lines.slice(start, end);
  const newer = lines.length - end;
  const right = scroll > 0
    ? <Text color={theme.warn}>↓ {newer} newer · pgdn</Text>
    : start > 0 ? <Text color={theme.muted}>↑ {start} earlier · pgup</Text> : null;
  return (
    <Panel title="Conversation" right={right} color={focusedColor} flexGrow={1} flexBasis={0} {...rest}>
      <Box ref={ref} flexDirection="column" flexGrow={1} flexBasis={0} overflow="hidden" justifyContent="flex-end">
        {visible.length === 0 ? (
          <EmptyConversation />
        ) : (
          visible.map((l, i) => <LineText key={start + i} line={l} />)
        )}
      </Box>
    </Panel>
  );
}

function EmptyConversation() {
  const tip = (key: string, text: string) => (
    <Text wrap="truncate-end">
      <Text color={theme.focus} bold>{`  ${key}`.padEnd(16)}</Text>
      <Text color={theme.muted}>{text}</Text>
    </Text>
  );
  return (
    <Box flexDirection="column">
      <Text bold>Nothing here yet.</Text>
      <Text color={theme.muted}>Plain text asks your own agent about this folder. A few things to try:</Text>
      <Text> </Text>
      {tip('/read @name', "ask a teammate's agent about their project")}
      {tip('/task @name', 'assign work; finished tasks are announced')}
      {tip('/broadcast', 'tell the whole team')}
      {tip('/', 'every command')}
    </Box>
  );
}

// ───────────────────────── team

export function TeamPanel({ members, me, now, max = 6 }: { members: Member[]; me: Member | null; now: number; max?: number }) {
  const sorted = [...members].sort((a, b) => {
    if (a.uid === me?.uid) return -1;
    if (b.uid === me?.uid) return 1;
    const ao = isOnline(a, now);
    const bo = isOnline(b, now);
    return ao === bo ? (ao ? a.name.localeCompare(b.name) : b.lastSeen - a.lastSeen) : ao ? -1 : 1;
  });
  const shown = sorted.slice(0, max);
  return (
    <Panel title="Team" right={<Text color={theme.muted}>{members.filter((m) => isOnline(m, now)).length}/{members.length} online</Text>} flexShrink={0}>
      {shown.map((m) => {
        const on = isOnline(m, now);
        const you = m.uid === me?.uid;
        const detail = on ? (you ? m.role : m.agent ?? '') : ago(m.lastSeen, now).replace(' ago', '');
        return (
          <Box key={m.uid} justifyContent="space-between">
            <Text wrap="truncate-end">
              <Text color={on ? theme.success : theme.muted}>{on ? GLYPHS.online : GLYPHS.offline}</Text>
              <Text color={on ? personColor(m.name) : theme.muted} bold={you}> {you ? 'you' : m.name}</Text>
            </Text>
            <Box flexShrink={0} marginLeft={1}>
              <Text color={theme.muted}>{detail}</Text>
            </Box>
          </Box>
        );
      })}
      {members.length > max ? <Text color={theme.muted}>+{members.length - max} more</Text> : null}
    </Panel>
  );
}

// ───────────────────────── tasks

export const GLYPH: Record<Task['status'], { g: string; c: string; word: string }> = {
  todo: { g: '○', c: 'white', word: 'to do' },
  in_progress: { g: '▸', c: theme.info, word: 'in progress' },
  needs_help: { g: '!', c: theme.danger, word: 'needs help' },
  done: { g: '✓', c: theme.success, word: 'done' },
  cancelled: { g: '✗', c: theme.muted, word: 'cancelled' },
};

const countTasks = (rows: Row[]) => rows.reduce((n, r) => n + (r.kind === 'task' ? 1 : 0), 0);

/** Rows of the task list, cut to `cap` lines around the selection, with "more" markers. */
export function TaskRows({
  rows, selId, focused, cap, meUid, filter,
}: { rows: Row[]; selId: string; focused: boolean; cap: number; meUid: string; filter: TaskFilter }) {
  const selIdx = indexOfTask(rows, selId);
  const w = windowRows(rows, selIdx, cap);
  const aboveTasks = countTasks(rows.slice(0, w.above));
  const belowTasks = countTasks(rows.slice(rows.length - w.below));
  const selected = (rows[selIdx] as { task?: Task } | undefined)?.task?.id;
  return (
    <>
      {w.above > 0 ? <Text color={theme.muted}>▲ {aboveTasks > 0 ? aboveTasks : w.above} more</Text> : null}
      {w.rows.map((r, i) => {
        if (r.kind === 'group') {
          return (
            <Text key={`g${r.id}`} bold color={r.color === 'white' ? theme.muted : r.color} wrap="truncate-end">
              {r.label} · {r.count}
            </Text>
          );
        }
        if (r.kind === 'done') {
          return (
            <Text key="done" color={theme.success} wrap="truncate-end">
              ✓ {r.count} done <Text color={theme.muted}>· {r.expanded ? 'hide' : 'show'} (v)</Text>
            </Text>
          );
        }
        const t = r.task;
        const sel = t.id === selected;
        const who = filter !== 'mine' && t.assigneeUid !== meUid ? `${t.assigneeName} · ` : '';
        const { g, c } = GLYPH[t.status];
        return (
          <Text key={t.id} wrap="truncate-end" inverse={focused && sel} bold={sel && !focused}>
            {sel ? <Text color={theme.focus}>{GLYPHS.pointer}</Text> : ' '}
            <Text color={c}>{g}</Text> <Text color={theme.muted}>T-{t.num}</Text> {who}{clip(t.text, 300)}
          </Text>
        );
      })}
      {w.below > 0 ? <Text color={theme.muted}>▼ {belowTasks > 0 ? belowTasks : w.below} more</Text> : null}
    </>
  );
}

export function FilterChips({ filter }: { filter: TaskFilter }) {
  return (
    <Text>
      {FILTERS.map((f) => (
        <Text key={f}>
          {filter === f
            ? <Text backgroundColor={theme.focus} color={theme.onPill} bold> {f[0]!.toUpperCase() + f.slice(1)} </Text>
            : <Text color={theme.muted}> {f[0]!.toUpperCase() + f.slice(1)} </Text>}
        </Text>
      ))}
    </Text>
  );
}

export function TasksPanel({
  tasks, meUid, filter, showDone, selId, focused, innerWidth, ...rest
}: {
  tasks: Task[]; meUid: string; filter: TaskFilter; showDone: boolean; selId: string; focused: boolean; innerWidth: number;
} & BoxProps) {
  const rows = buildRows(tasks, meUid, filter, showDone);
  const [ref, h] = useHeight(6);
  const c = counts(tasks, meUid);
  const sel = (rows[indexOfTask(rows, selId)] as { task?: Task } | undefined)?.task;
  const lines = sel ? peek(sel, innerWidth) : [];
  return (
    <Panel
      title={`Tasks · ${tasks.length}`}
      right={<Text color={theme.muted}>{c.mine} mine</Text>}
      color={focused ? theme.focus : theme.border}
      flexGrow={1}
      flexBasis={0}
      {...rest}
    >
      <FilterChips filter={filter} />
      <Box ref={ref} flexDirection="column" flexGrow={1} flexBasis={0} overflow="hidden">
        {rows.length === 0 ? (
          <Text color={theme.muted}>{tasks.length === 0 ? 'No tasks yet. Try /task @name what to do.' : 'Nothing here. Press m for another view.'}</Text>
        ) : (
          <TaskRows rows={rows} selId={selId} focused={focused} cap={h} meUid={meUid} filter={filter} />
        )}
      </Box>
      <Box flexDirection="column" flexShrink={0} height={5} borderStyle="single" borderColor={theme.border} borderLeft={false} borderRight={false} borderBottom={false}>
        <Text color={theme.muted} wrap="truncate-end">
          {sel ? `T-${sel.num} · ${sel.assigneeUid === meUid ? 'you' : sel.assigneeName} · from ${sel.assignerName}` : ' '}
        </Text>
        <Text wrap="truncate-end">{lines[0] ?? ' '}</Text>
        <Text wrap="truncate-end">{lines[1] ?? ' '}</Text>
        <Text color={focused ? theme.focus : theme.muted}>{sel ? (focused ? 'enter to open' : 'tab to focus') : ' '}</Text>
      </Box>
    </Panel>
  );
}

