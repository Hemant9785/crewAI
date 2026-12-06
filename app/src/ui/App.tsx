import { Box, Text, useApp, useInput } from 'ink';
import { useEffect, useRef, useState } from 'react';
import type { AgentRunner } from '../agents.js';
import { BackendError, type Backend } from '../backend.js';
import type { LocalStore, Session, SessionSummary } from '../config.js';
import { Engine } from '../engine.js';
import type { AgentName, Team } from '../types.js';
import { Chat } from './Chat.js';
import { Onboarding } from './Onboarding.js';
import { Brand } from './chrome.js';
import { Resume } from './Resume.js';
import { GLYPHS, theme } from './theme.js';

export interface AppProps {
  backend: Backend;
  store: LocalStore;
  runner: AgentRunner;
  folder: string;
  /** Lets the caller stop the engine after the UI exits. */
  holder?: { engine?: Engine };
  /** Force the resume screen even for a brand-new folder (tests). */
  engineOptions?: { tickMs?: number; heartbeatMs?: number };
  /** Opens pages the person asked for (/plan upgrade, /plan manage). Only the real program passes it. */
  openLink?: (url: string) => boolean;
}

type Phase = 'loading' | 'offline' | 'onboarding' | 'resume' | 'chat';

const RETRY_MS = 5000;
const closedNotice = (team: string) => `${team} is no longer active. Its owner closed it.`;

export function App({ backend, store, runner, folder, holder, engineOptions, openLink }: AppProps) {
  const { exit } = useApp();
  const [phase, setPhase] = useState<Phase>('loading');
  const [engine, setEngine] = useState<Engine | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [agents, setAgents] = useState<AgentName[]>([]);
  const started = useRef(false);
  const [offlineMsg, setOfflineMsg] = useState('');
  /** Why the team screen is showing, for example after leaving. */
  const [notice, setNotice] = useState('');

  async function begin(team: Team) {
    const e = new Engine({ backend, store, runner, folder, openLink, ...engineOptions });
    if (holder) holder.engine = e;
    await e.start(team);
    setEngine(e);
    const list = store.listSessions(folder);
    setSessions(list);
    if (list.length) setPhase('resume');
    else startNew(e);
  }

  /** Go back to the join or create screen. `settle` updates what this device remembers. */
  async function toTeamScreen(settle: () => void, message = '') {
    setPhase('loading');
    // Stop first, so nothing from the old team is answered or written afterwards.
    await engine?.stop();
    if (holder) holder.engine = undefined;
    settle();
    setNotice(message);
    setEngine(null);
    setSession(null);
    setPhase('onboarding');
  }

  // The owner may close the team while it is open here.
  useEffect(() => {
    if (!engine) return;
    let done = false;
    const check = () => {
      const { inactive, team } = engine.state;
      if (done || !inactive || !team) return;
      done = true;
      void toTeamScreen(() => store.forgetTeam(team.id), closedNotice(team.name));
    };
    const un = engine.subscribe(check);
    check();
    return un;
  }, [engine]);

  function startNew(e: Engine | null = engine) {
    if (!e) return;
    // Start from the service's clock: event times are server times.
    const s = store.newSession(folder, e.time());
    e.attach(s, e.time());
    setSession(s);
    setPhase('chat');
  }

  function resume(id: string) {
    const s = store.loadSession(folder, id);
    if (!s || !engine) return startNew();
    engine.attach(s, s.updatedAt);
    setSession(s);
    setPhase('chat');
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    let timer: NodeJS.Timeout | undefined;
    let cancelled = false;
    const open = async (): Promise<void> => {
      const saved = store.settings();
      if (saved.teamId) {
        try {
          const team = await backend.getTeam(saved.teamId);
          if (team?.closedAt !== undefined) {
            store.forgetTeam(team.id);
            setNotice(closedNotice(team.name));
          } else if (team) return await begin(team);
        } catch (e) {
          // Offline or the service is down: keep the saved team and try again, never re-onboard.
          if (!(e instanceof BackendError) || e.code === 'unavailable') {
            if (cancelled) return;
            setOfflineMsg(e instanceof BackendError ? e.message : "Can't reach the team service.");
            setPhase('offline');
            timer = setTimeout(() => void open(), RETRY_MS);
            return;
          }
          /* no longer a member (removed or left): fall through to onboarding */
        }
      }
      setPhase('onboarding');
    };
    void (async () => {
      setAgents(await runner.detect());
      await open();
    })();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  useInput(
    (input, key) => {
      if (input === 'q' || key.escape) exit();
    },
    { isActive: phase === 'offline' },
  );

  if (phase === 'loading') return <Text><Brand /><Text color={theme.warn}>  {GLYPHS.busy} Connecting…</Text></Text>;
  if (phase === 'offline') {
    return (
      <Box flexDirection="column">
        <Text><Brand /><Text color={theme.warn}>  {GLYPHS.busy} {offlineMsg} Retrying every few seconds…</Text></Text>
        <Text color={theme.muted}>Your team ({store.settings().teamName || 'saved team'}) is kept. Press q to quit.</Text>
      </Box>
    );
  }
  if (phase === 'onboarding') {
    return (
      <Onboarding
        backend={backend}
        folder={folder}
        agents={agents}
        pastTeams={store.settings().pastTeams}
        notice={notice}
        onForget={(teamId) => store.forgetPastTeam(teamId)}
        onDone={(team, displayName) => {
          setNotice('');
          store.useTeam(team.id, team.name, displayName);
          void begin(team);
        }}
      />
    );
  }
  if (!engine) return <Box />;
  if (phase === 'resume') {
    return <Resume engine={engine} sessions={sessions} folder={folder} onPick={resume} onNew={() => startNew()} />;
  }
  return (
    <Chat key={session?.id} engine={engine} folder={folder} onQuit={exit} onNew={() => startNew()} onSwitchTeam={() => void toTeamScreen(() => store.switchAwayFromTeam())}
      onLeft={(message) => void toTeamScreen(() => {}, message)}
    />
  );
}
