import { Box, Text, useInput } from 'ink';
import { useEffect, useRef, useState } from 'react';
import { COMMANDS, activeMention, mentionName } from '../commands.js';
import { isOnline, type Member } from '../types.js';
import { StatusBar } from './chrome.js';
import { applyEdit } from './editing.js';
import { useLive } from './useLive.js';
import { GLYPHS, personColor, theme } from './theme.js';

export interface ComposerProps {
  members: Member[];
  meUid: string;
  history: string[];
  now: number;
  onSubmit: (text: string) => void;
  onEmptyChange?: (empty: boolean) => void;
  /** Tab pressed while the box is empty. */
  onTab?: () => void;
  placeholder?: string;
  /** False while another part of the screen has keyboard focus. The draft stays. */
  active?: boolean;
  hint?: string;
  /** Names the keyboard mode in the status bar (CHAT, TASKS). */
  mode?: string;
  /** Put text back in the box (a message that was not sent). Ignored if the user already started typing. */
  restore?: { text: string; n: number };
}

/** The command and people menus show at most this many rows and scroll with the selection. */
const MENU_ROWS = 8;

const STRICT_NO_ARGS = ['leave', 'invite', 'tasks', 'threads', 'new', 'help', 'quit'];
const OPTIONAL_ARGS = ['team', 'agent'];

export function Composer({ members, meUid, history, now, onSubmit, onEmptyChange, onTab, placeholder, restore, active = true, hint, mode = 'CHAT' }: ComposerProps) {
  const [live, update] = useLive({ value: '', cursor: 0, sel: 0, hist: -1, closedFor: null as string | null });
  const draft = useRef('');

  /** Menus and mentions for a given text, worked out from the live state so a key never acts on an old redraw. */
  const view = (st: ReturnType<typeof live>) => {
    const slash = /^\/(\S*)$/.exec(st.value);
    const cmds = slash ? COMMANDS.filter((c) => c.name.startsWith(slash[1]!.toLowerCase())) : [];
    const mention = slash ? null : activeMention(st.value.slice(0, st.cursor));
    const people = mention
      ? members.filter((m) => mentionName(m.name).toLowerCase().startsWith(mention.query.toLowerCase()))
      : [];
    const open: 'cmd' | 'mention' | null = st.closedFor === st.value ? null : cmds.length ? 'cmd' : people.length ? 'mention' : null;
    const count = open === 'cmd' ? cmds.length : people.length;
    const shown = Math.min(st.sel, Math.max(0, count - 1));
    return { cmds, mention, people, open, count, shown };
  };

  const { value, cursor } = live();
  const { cmds, people, open, count, shown } = view(live());
  const first = Math.max(0, Math.min(shown - MENU_ROWS + 1, count - MENU_ROWS));
  const inView = (i: number) => i >= first && i < first + MENU_ROWS;

  useEffect(() => {
    onEmptyChange?.(value === '');
  }, [value, onEmptyChange]);

  const set = (v: string, c = v.length) => update({ value: v, cursor: c, sel: 0 });

  const restored = useRef(0);
  useEffect(() => {
    if (!restore || restore.n === restored.current) return;
    restored.current = restore.n;
    if (live().value === '') set(restore.text);
  }, [restore]);

  useInput((input, key) => {
    const st = live();
    const { value, cursor, hist } = st;
    const { cmds, mention, people, open, count, shown } = view(st);
    const insertMention = (m: Member) => {
      const head = `${value.slice(0, mention!.start)}@${mentionName(m.name)} `;
      set(head + value.slice(cursor), head.length);
    };
    if (key.return) {
      if (open === 'cmd') {
        const c = cmds[shown]!;
        const exact = value.trim().toLowerCase() === `/${c.name}`;
        if (STRICT_NO_ARGS.includes(c.name) || (exact && OPTIONAL_ARGS.includes(c.name))) {
          onSubmit(`/${c.name}`);
          set('');
        } else set(`/${c.name} `);
        return;
      }
      if (open === 'mention') {
        insertMention(people[shown]!);
        return;
      }
      const text = value.trim();
      if (!text) return;
      onSubmit(text);
      update({ hist: -1 });
      set('');
      return;
    }
    if (key.tab) {
      if (open === 'cmd') set(`/${cmds[shown]!.name} `);
      else if (open === 'mention') insertMention(people[shown]!);
      // With nothing typed, Tab belongs to the screen (move to the task panel). Decided here, from the text
      // itself, so a Tab right after typing can never be mistaken for "the box is empty".
      else if (value === '') onTab?.();
      return;
    }
    if (key.escape) {
      // Esc closes an open menu and keeps the text (a lone "/" is just the menu, so it goes too).
      // With no menu open, it clears the box.
      if (open && value !== '/') update({ sel: 0, closedFor: value });
      else set('');
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (open) {
        update({ sel: (shown + (key.downArrow ? 1 : count - 1)) % count });
        return;
      }
      if (history.length === 0) return;
      if (key.upArrow) {
        if (hist === -1) draft.current = value;
        const next = Math.min(hist + 1, history.length - 1);
        update({ hist: next });
        set(history[history.length - 1 - next]!);
      } else if (hist >= 0) {
        const next = hist - 1;
        update({ hist: next });
        set(next === -1 ? draft.current : history[history.length - 1 - next]!);
      }
      return;
    }
    const r = applyEdit(value, cursor, input, key);
    if (r) update({ value: r.value, cursor: r.cursor, sel: 0, hist: -1 });
  }, { isActive: active });

  const before = value.slice(0, cursor);
  const at = value.slice(cursor, cursor + 1) || ' ';
  const after = value.slice(cursor + 1);

  return (
    <Box flexDirection="column">
      {open ? (
        <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1}>
          {first > 0 ? <Text color={theme.muted}>  ▲ {first} more</Text> : null}
          {open === 'cmd' &&
            cmds.map((c, i) => !inView(i) ? null : (
              <Text key={c.name} wrap="truncate-end">
                {i === shown ? <Text color={theme.focus}>{GLYPHS.pointer} </Text> : '  '}
                <Text color={i === shown ? theme.focus : undefined} bold={i === shown}>{`/${c.name}`.padEnd(12)}</Text>
                <Text color={theme.muted}>{c.desc}</Text>
              </Text>
            ))}
          {open === 'mention' &&
            people.map((m, i) => {
              if (!inView(i)) return null;
              const on = isOnline(m, now);
              return (
                <Text key={m.uid} wrap="truncate-end">
                  {i === shown ? <Text color={theme.focus}>{GLYPHS.pointer} </Text> : '  '}
                  <Text color={on ? theme.success : theme.muted}>{on ? GLYPHS.online : GLYPHS.offline}</Text>
                  <Text color={personColor(m.name)} bold={i === shown}>{` ${mentionName(m.name)}`}</Text>
                  {m.uid === meUid ? ' (you)' : ''}
                  <Text color={theme.muted}>{on ? `  ${m.agent ?? 'no agent'}` : '  offline'}</Text>
                </Text>
              );
            })}
          {count > first + MENU_ROWS ? <Text color={theme.muted}>  ▼ {count - first - MENU_ROWS} more</Text> : null}
        </Box>
      ) : null}
      <Box borderStyle="round" borderColor={active ? theme.focus : theme.border} paddingX={1}>
        <Text color={active ? theme.focus : theme.muted}>{GLYPHS.prompt} </Text>
        {value === '' && placeholder ? (
          <Text>
            <Text inverse={active}> </Text>
            <Text color={theme.muted}>{placeholder}</Text>
          </Text>
        ) : (
          <Text>
            {before}
            <Text inverse>{at}</Text>
            {after}
          </Text>
        )}
      </Box>
      <StatusBar mode={mode} hint={hint ?? '/ commands   @ teammates   enter send   ctrl+c quit'} />
    </Box>
  );
}
