import { Box, Text, useInput } from 'ink';
import { useEffect, useState } from 'react';
import type { Engine } from '../engine.js';
import { clip, hhmm } from '../format.js';
import { openUrl } from '../openUrl.js';
import { threadLabel } from '../threads.js';
import type { Thread, ThreadMessage, Verdict } from '../types.js';
import { Header, Pill, StatusBar } from './chrome.js';
import { applyEdit } from './editing.js';
import { useLive, useLiveState } from './useLive.js';
import { GLYPHS, initials, personColor, theme } from './theme.js';
import { INDENT, type Line } from './feed.js';
import { LineText, Panel } from './Panels.js';
import { wrap } from './textlayout.js';
import { shortPath } from './useEngine.js';
import { useHeight, type Size } from './useTerminal.js';

type Pane = 'list' | 'detail';
const VERDICTS: { v: Verdict; label: string }[] = [
  { v: 'comment', label: 'Comment' },
  { v: 'approved', label: 'Approve' },
  { v: 'changes', label: 'Request changes' },
];
const VERDICT: Record<string, { text: string; color: string }> = {
  approved: { text: 'approved', color: theme.success },
  changes: { text: 'asked for changes', color: theme.danger },
};

/** One message: badge, name, verdict and time on the first line, the text indented under the name. */
function bubbleLines(m: ThreadMessage, width: number, meUid: string): Line[] {
  const mine = m.fromUid === meUid;
  const name = mine ? 'you' : m.fromName;
  const color = mine ? theme.brand : personColor(m.fromName);
  const verdict = VERDICT[m.verdict];
  const head: Line = [
    { t: ` ${initials(m.fromName)} `, bg: color, color: theme.onPill, bold: true },
    { t: '  ' },
    { t: name, bold: true, color },
    ...(verdict ? [{ t: '  ' }, { t: ` ${verdict.text} `, bg: verdict.color, color: theme.onPill, bold: true }] : []),
  ];
  const used = head.reduce((n, x) => n + x.t.length, 0);
  const out: Line[] = [[...head, { t: ' '.repeat(Math.max(2, width - used - 5)) }, { t: hhmm(m.createdAt), color: theme.muted }]];
  for (const l of wrap(m.text, Math.max(8, width - INDENT))) out.push([{ t: ' '.repeat(INDENT) }, { t: l }]);
  out.push([{ t: '' }]);
  return out;
}

export function ThreadsView({
  engine, threads, meUid, size, narrow, team, folder, taskId, initialId, onClose,
}: {
  engine: Engine; threads: Thread[]; meUid: string; size: Size; narrow: boolean; team: string; folder: string;
  /** Show only conversations about this task. */
  taskId?: string;
  initialId?: string;
  onClose: () => void;
}) {
  const shown = taskId ? threads.filter((t) => t.taskId === taskId) : threads;
  const [selId, setSelId, getSelId] = useLiveState(initialId ?? '');
  const [pane, setPane, getPane] = useLiveState<Pane>(initialId ? 'detail' : 'list');
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [box, setBox] = useLive({ text: '', cursor: 0 });
  const { text, cursor } = box();
  const [verdictIx, setVerdictIx] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [notice, setNotice] = useState('');
  const sel = shown.find((t) => t.id === selId) ?? shown[0];
  const isReviewer = !!sel && sel.kind === 'review' && sel.createdByUid !== meUid;
  const isAuthor = !!sel && sel.createdByUid === meUid;
  const unreadIds = new Set(engine.unreadThreads().map((t) => t.id));

  // Live messages for the selected conversation.
  useEffect(() => {
    setMessages([]);
    setScroll(0);
    if (!sel) return;
    return engine.subscribeThreadMessages(sel.id, setMessages);
  }, [sel?.id]);

  // Reading a conversation clears its "new" marker, including replies that arrive while it is open.
  useEffect(() => {
    if (sel && pane === 'detail') engine.markThreadSeen(sel.id);
  }, [sel?.id, sel?.updatedAt, pane]);

  const send = async () => {
    const sending = box().text.trim();
    const sel = shown.find((t) => t.id === getSelId()) ?? shown[0];
    if (!sel || !sending) return;
    const err = await engine.reply(sel.id, sending, isReviewer ? VERDICTS[verdictIx]!.v : undefined);
    if (err) setNotice(err);
    else {
      // Keep anything typed while it was sending.
      if (box().text.trim() === sending) setBox({ text: '', cursor: 0 });
      setNotice('');
      setScroll(0);
    }
  };

  useInput((input, key) => {
    const pane = getPane();
    const sel = shown.find((t) => t.id === getSelId()) ?? shown[0];
    const isReviewer = !!sel && sel.kind === 'review' && sel.createdByUid !== meUid;
    const isAuthor = !!sel && sel.createdByUid === meUid;
    if (pane === 'list') {
      if (key.escape || input === 'q') return onClose();
      const at = Math.max(0, shown.findIndex((t) => t.id === sel?.id));
      if (key.upArrow && shown.length) setSelId(shown[(at + shown.length - 1) % shown.length]!.id);
      else if (key.downArrow && shown.length) setSelId(shown[(at + 1) % shown.length]!.id);
      else if ((key.return || key.rightArrow) && sel) setPane('detail');
      return;
    }
    // detail: the keyboard is a text box
    if (key.escape) {
      if (box().text) setBox({ text: '', cursor: 0 });
      else setPane('list');
      return;
    }
    if (key.pageUp) return setScroll((s) => s + 5);
    if (key.pageDown) return setScroll((s) => Math.max(0, s - 5));
    if (key.tab) {
      if (isReviewer) setVerdictIx((verdictIx + 1) % VERDICTS.length);
      return;
    }
    if (key.return) return void send();
    if (key.ctrl && input === 'o') {
      if (sel?.prUrl && !openUrl(sel.prUrl)) setNotice("Couldn't open the link. Copy it from above.");
      return;
    }
    if (key.ctrl && input === 'x') {
      if (sel && isAuthor) void engine.setThreadStatus(sel.id, sel.status === 'open' ? 'closed' : 'open').then((e) => e && setNotice(e));
      return;
    }
    const r = applyEdit(box().text, box().cursor, input, key);
    if (r) setBox({ text: r.value, cursor: r.cursor });
  });

  const listW = narrow ? size.columns : 40;
  const detailW = narrow ? size.columns : size.columns - listW - 1;
  const showList = !narrow || pane === 'list';
  const showDetail = !narrow || pane === 'detail';
  const [bodyRef, bodyH] = useHeight(8);

  const lines = sel ? messages.flatMap((m) => bubbleLines(m, detailW - 4, meUid)) : [];
  const maxScroll = Math.max(0, lines.length - bodyH);
  const up = Math.min(scroll, maxScroll);
  const end = lines.length - up;
  const visible = lines.slice(Math.max(0, end - bodyH), end);

  const before = text.slice(0, cursor);
  const at = text.slice(cursor, cursor + 1) || ' ';
  const after = text.slice(cursor + 1);
  const closed = sel?.status === 'closed';

  return (
    <Box flexDirection="column" height={size.rows - 1} width={size.columns}>
      <Header team={team} section={taskId ? 'Follow-ups' : 'Conversations'} place={narrow ? undefined : shortPath(folder)}>
        <Text color={theme.muted}><Text bold>esc</Text> back</Text>
      </Header>
      <Box flexGrow={1} flexBasis={0}>
        {showList ? (
          <Panel title={`${shown.length === 1 ? 'Conversation' : 'Conversations'} · ${shown.length}`} color={pane === 'list' ? theme.focus : theme.border} width={listW} flexShrink={0}>
            {shown.length === 0 ? (
              <Text color={theme.muted} wrap="wrap">
                Nothing yet. Ask about a task with /followup T-4 your question, or share a pull request with /review link @name comments.
              </Text>
            ) : (
              shown.slice(0, Math.max(3, bodyH + 2)).map((t) => {
                const on = t.id === sel?.id;
                return (
                  <Text key={t.id} wrap="truncate-end" inverse={on && pane === 'list'} bold={on && pane !== 'list'} dimColor={t.status === 'closed'}>
                    {unreadIds.has(t.id) ? <Text color={theme.focus}>{GLYPHS.online} </Text> : '  '}
                    <Text color={t.kind === 'review' ? theme.info : theme.muted}>{t.kind === 'review' ? GLYPHS.review : GLYPHS.mail} </Text>
                    {threadLabel(t)} · {t.lastFromUid === meUid ? 'you' : t.lastFromName}: {clip(t.lastText, 80)}
                  </Text>
                );
              })
            )}
          </Panel>
        ) : null}
        {showDetail ? (
          <Panel
            title={sel ? threadLabel(sel) : 'Conversation'}
            right={sel ? <Pill color={closed ? theme.muted : theme.success}>{closed ? 'closed' : 'open'}</Pill> : null}
            color={pane === 'detail' ? theme.focus : theme.border}
            flexGrow={1}
            flexBasis={0}
            marginLeft={narrow ? 0 : 1}
          >
            {sel ? (
              <>
                <Text color={theme.muted} wrap="truncate-end">
                  {sel.kind === 'review' ? 'Review' : 'Follow-up'} · with {sel.participantNames.filter((_, i) => sel.participants[i] !== meUid).join(', ')}
                  {sel.taskNum ? ` · task T-${sel.taskNum}` : ''}
                </Text>
                {sel.prUrl ? (
                  <Text wrap="truncate-end">
                    <Text color={theme.info}>{GLYPHS.review} {sel.prUrl}</Text>
                    <Text color={theme.muted}>  ctrl+o opens it</Text>
                  </Text>
                ) : null}
                <Box ref={bodyRef} flexDirection="column" flexGrow={1} flexBasis={0} overflow="hidden" justifyContent="flex-end" marginTop={1}>
                  {visible.map((l, i) => <LineText key={i} line={l} />)}
                </Box>
                {up > 0 ? <Text color={theme.warn}>↓ older messages shown · pgdn for the latest</Text> : null}
                {isReviewer && !closed ? (
                  <Text>
                    {VERDICTS.map((x, i) => (
                      <Text key={x.v}>
                        {i === verdictIx ? <Text backgroundColor={theme.focus} color={theme.onPill} bold> {x.label} </Text> : <Text color={theme.muted}> {x.label} </Text>}
                      </Text>
                    ))}
                    <Text color={theme.muted}>  tab to choose</Text>
                  </Text>
                ) : null}
                <Box borderStyle="round" borderColor={!closed && pane === 'detail' ? theme.focus : theme.border} paddingX={1} flexShrink={0}>
                  {closed ? (
                    <Text color={theme.muted}>This conversation is closed.{isAuthor ? ' ctrl+x reopens it.' : ''}</Text>
                  ) : (
                    <Text wrap="truncate-end">
                      <Text color={theme.focus}>{GLYPHS.prompt} </Text>
                      {text === '' && pane !== 'detail' ? <Text color={theme.muted}>enter to reply</Text> : (
                        <>
                          {before}
                          <Text inverse={pane === 'detail'}>{at}</Text>
                          {after}
                        </>
                      )}
                    </Text>
                  )}
                </Box>
                {notice ? <Text color={theme.danger} wrap="truncate-end">{notice}</Text> : null}
              </>
            ) : (
              <Text color={theme.muted}>Pick a conversation on the left.</Text>
            )}
          </Panel>
        ) : null}
      </Box>
      <StatusBar
        mode={pane === 'list' ? 'THREADS' : 'REPLY'}
        hint={pane === 'list'
          ? '↑↓ choose · enter open · esc back'
          : `enter send · esc ${text ? 'clear' : 'list'} · pgup/pgdn scroll${isReviewer ? ' · tab verdict' : ''}${sel?.prUrl ? ' · ctrl+o open link' : ''}${isAuthor ? ' · ctrl+x close' : ''}`}
      />
    </Box>
  );
}
