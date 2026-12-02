import { Box, Text, useInput } from 'ink';
import { useEffect, useState } from 'react';
import type { Engine } from '../engine.js';
import { hhmm } from '../format.js';
import type { Task, TaskStatus, Thread } from '../types.js';
import { Header, StatusBar } from './chrome.js';
import { applyEdit } from './editing.js';
import { useLive, useLiveState } from './useLive.js';
import { GLYPHS, theme } from './theme.js';
import { FilterChips, GLYPH, Panel, TaskRows } from './Panels.js';
import { FILTERS, buildRows, indexOfTask, taskRows, type TaskFilter } from './tasklist.js';
import { wrap } from './textlayout.js';
import { shortPath } from './useEngine.js';
import { useHeight, type Size } from './useTerminal.js';

type Pane = 'list' | 'detail';

function timeline(t: Task): { at: number; text: string }[] {
  const out = [{ at: t.createdAt, text: `${t.assignerName} assigned it` }];
  if (t.updatedAt - t.createdAt > 1000) {
    out.push({ at: t.updatedAt, text: `${GLYPH[t.status].word}${t.note ? ` — ${t.note}` : ''}` });
  }
  return out;
}

export function TaskView({
  engine, tasks, threads, meUid, size, narrow, team, folder, initial, onOpenThreads, onClose,
}: {
  engine: Engine; tasks: Task[]; threads: Thread[]; meUid: string; size: Size; narrow: boolean; team: string; folder: string;
  /** Open the private conversations about a task. */
  onOpenThreads: (taskId: string) => void;
  /** Where the list was when the view opened, so the same task stays selected. */
  initial?: { selId: string; filter: TaskFilter; showDone: boolean };
  onClose: () => void;
}) {
  const [filter, setFilter, getFilter] = useLiveState<TaskFilter>(initial?.filter ?? 'mine');
  const [showDone, setShowDone, getShowDone] = useLiveState(initial?.showDone ?? false);
  const [selId, setSelId, getSelId] = useLiveState(initial?.selId ?? '');
  const [pane, setPane, getPane] = useLiveState<Pane>('list');
  const [scroll, setScroll] = useState(0);
  const [asking, setAsking, getAsking] = useLiveState(false);
  const [ask, setAsk] = useLive({ text: '', cursor: 0 });
  const { text: askText, cursor: askCursor } = ask();
  const [notice, setNotice] = useState('');

  const rows = buildRows(tasks, meUid, filter, showDone);
  const list = taskRows(rows);
  const selIdx = indexOfTask(rows, selId);
  const sel = (rows[selIdx] as { task?: Task } | undefined)?.task;
  useEffect(() => setScroll(0), [sel?.id]);

  /** The list and selected task as of the latest keys, not the last redraw. */
  const current = () => {
    const rows = buildRows(tasks, meUid, getFilter(), getShowDone());
    return { list: taskRows(rows), sel: (rows[indexOfTask(rows, getSelId())] as { task?: Task } | undefined)?.task };
  };

  const act = (status: TaskStatus) => {
    const t = current().sel;
    if (t) void engine.setTaskStatus(t.id, status);
  };

  const sendAsk = async () => {
    const text = ask().text.trim();
    const sel = current().sel;
    if (!sel || !text) return;
    setAsk({ text: '', cursor: 0 });
    const msg = await engine.followUpOnTask(sel.num, text);
    setNotice(msg);
    setAsking(false);
  };

  useInput((input, key) => {
    const { list, sel } = current();
    const pane = getPane();
    const filter = getFilter();
    if (getAsking()) {
      // The keyboard is a text box while a follow-up is being written.
      if (key.escape) {
        setAsking(false);
        setAsk({ text: '', cursor: 0 });
      } else if (key.return) void sendAsk();
      else {
        const r = applyEdit(ask().text, ask().cursor, input, key);
        if (r) setAsk({ text: r.value, cursor: r.cursor });
      }
      return;
    }
    if (key.escape || input === 'q') {
      if (pane === 'detail') setPane('list');
      else onClose();
      return;
    }
    if (input === 's') return act('in_progress');
    if (input === 'd') return act('done');
    if (input === 'h') return act('needs_help');
    if (input === 'x') return act('cancelled');
    if (input === 'f' && sel) {
      setNotice('');
      return setAsking(true);
    }
    if (input === 't' && sel) return onOpenThreads(sel.id);
    if (pane === 'list') {
      const at = Math.max(0, list.findIndex((t) => t.id === sel?.id));
      if (key.upArrow && list.length) setSelId(list[(at + list.length - 1) % list.length]!.id);
      else if (key.downArrow && list.length) setSelId(list[(at + 1) % list.length]!.id);
      else if ((key.rightArrow || key.return) && sel) setPane('detail');
      else if (input === 'm') setFilter(FILTERS[(FILTERS.indexOf(filter) + 1) % FILTERS.length]!);
      else if (input === 'v') setShowDone(!getShowDone());
    } else if (key.upArrow) setScroll((s) => Math.max(0, s - 1));
    else if (key.downArrow) setScroll((s) => s + 1);
    else if (key.pageUp) setScroll((s) => Math.max(0, s - 5));
    else if (key.pageDown) setScroll((s) => s + 5);
    else if (key.leftArrow) setPane('list');
  });

  const listW = narrow ? size.columns : 38;
  const detailW = narrow ? size.columns : size.columns - listW - 1;
  const showList = !narrow || pane === 'list';
  const showDetail = !narrow || pane === 'detail';
  const [listRef, listH] = useHeight(8);
  // The detail panel's body is measured once; the description gets whatever the fixed rows below it leave.
  const [bodyRef, bodyH] = useHeight(12);

  const lines = sel ? wrap(sel.text, detailW - 4) : [];
  const fixedRows = 1 + (sel ? timeline(sel).length : 0) + 1 + 2 + (asking || notice ? 3 : 0); // meta, timeline, actions, spacer and scroll note
  const descH = Math.max(2, bodyH - fixedRows);
  const maxScroll = Math.max(0, lines.length - descH);
  const from = Math.min(scroll, maxScroll);
  const shown = lines.slice(from, from + descH);

  const related = sel ? threads.filter((t) => t.taskId === sel.id) : [];
  const relatedNew = new Set(engine.unreadThreads().map((t) => t.id));
  const newCount = related.filter((t) => relatedNew.has(t.id)).length;
  const actions: string[] = [];
  if (sel) {
    if (sel.status !== 'in_progress' && sel.status !== 'done') actions.push('[s] Start');
    if (sel.status !== 'done') actions.push('[d] Done');
    if (sel.status !== 'needs_help' && sel.status !== 'done') actions.push('[h] Need help');
    if (sel.status !== 'cancelled' && sel.status !== 'done') actions.push('[x] Cancel');
    actions.push('[f] Ask follow-up');
    if (related.length > 0) actions.push('[t] Follow-ups (' + related.length + (newCount ? ', ' + newCount + ' new' : '') + ')');
  }

  return (
    <Box flexDirection="column" height={size.rows - 1} width={size.columns}>
      <Header team={team} section="Tasks" place={narrow ? undefined : shortPath(folder)}>
        <Text color={theme.muted}><Text bold>esc</Text> back to chat</Text>
      </Header>
      <Box flexGrow={1} flexBasis={0}>
        {showList ? (
          <Panel
            title={`Tasks · ${tasks.length}`}
            right={<FilterChips filter={filter} />}
            color={pane === 'list' ? theme.focus : theme.border}
            width={listW}
            flexShrink={0}
          >
            <Box ref={listRef} flexDirection="column" flexGrow={1} flexBasis={0} overflow="hidden">
              {rows.length === 0 ? (
                <Text color={theme.muted}>{tasks.length === 0 ? 'No tasks yet. Assign one with /task @name what to do.' : 'Nothing here. Press m.'}</Text>
              ) : (
                <TaskRows rows={rows} selId={selId} focused={pane === 'list'} cap={listH} meUid={meUid} filter={filter} />
              )}
            </Box>
          </Panel>
        ) : null}
        {showDetail ? (
          <Panel
            title={sel ? `T-${sel.num}` : 'Task'}
            right={sel ? <Text color={GLYPH[sel.status].c}>{GLYPH[sel.status].g} {GLYPH[sel.status].word}</Text> : null}
            color={pane === 'detail' ? theme.focus : theme.border}
            flexGrow={1}
            flexBasis={0}
            marginLeft={narrow ? 0 : 1}
          >
            {sel ? (
              <>
                <Box ref={bodyRef} flexDirection="column" flexGrow={1} flexBasis={0} overflow="hidden">
                <Box flexDirection="column" height={shown.length}>
                  {shown.map((l, i) => (
                    <Text key={from + i}>{l === '' ? ' ' : l}</Text>
                  ))}
                </Box>
                <Box flexDirection="column" flexShrink={0} marginTop={1}>
                  {lines.length > descH ? (
                    <Text color={theme.muted}>lines {from + 1}–{from + shown.length} of {lines.length}{from < maxScroll ? ' · ↓ to read more' : ''}</Text>
                  ) : null}
                  <Text>
                    <Text color={theme.muted}>From </Text>{sel.assignerName}   <Text color={theme.muted}>To </Text>{sel.assigneeUid === meUid ? 'you' : sel.assigneeName}
                  </Text>
                  <Box flexDirection="column" borderStyle="single" borderColor={theme.border} borderTop={false} borderRight={false} borderBottom={false} paddingLeft={1}>
                    {timeline(sel).map((e) => (
                      <Text key={e.at + e.text} wrap="truncate-end"><Text color={theme.muted}>{hhmm(e.at)}</Text>  {e.text}</Text>
                    ))}
                  </Box>
                  <Text color={theme.focus} wrap="wrap">{actions.join('   ') || ' '}</Text>
                  {asking ? (
                    <Box borderStyle="round" borderColor={theme.focus} paddingX={1}>
                      <Text wrap="truncate-end">
                        <Text color={theme.focus}>{GLYPHS.prompt} </Text>
                        {askText.slice(0, askCursor)}
                        <Text inverse>{askText.slice(askCursor, askCursor + 1) || ' '}</Text>
                        {askText.slice(askCursor + 1)}
                      </Text>
                    </Box>
                  ) : null}
                  {asking ? <Text color={theme.muted} wrap="truncate-end">Goes only to the other person on this task. enter send · esc cancel</Text> : null}
                  {!asking && notice ? <Text color={theme.success} wrap="truncate-end">{notice}</Text> : null}
                </Box>
                </Box>
              </>
            ) : (
              <Text color={theme.muted}>Pick a task on the left.</Text>
            )}
          </Panel>
        ) : null}
      </Box>
      <StatusBar
        mode="TASKS"
        hint={pane === 'list'
          ? `↑↓ choose · ${narrow ? 'enter open' : '→ detail'} · m view · v finished · s/d/h/x act · f ask · t follow-ups · esc back`
          : '↑↓ read · ← list · s/d/h/x act · esc back'}
      />
    </Box>
  );
}
