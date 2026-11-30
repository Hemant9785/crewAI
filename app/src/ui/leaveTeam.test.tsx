import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeRunner } from '../agents.js';
import { parseInput } from '../commands.js';
import { KEY, cleanupWorlds, tick, world } from '../testing/uiWorld.js';
import { App } from './App.js';

afterEach(cleanupWorlds);

type World = Awaited<ReturnType<typeof world>>;
type Screen = Awaited<ReturnType<World['mount']>>;

async function askToLeave({ type, waitFor }: Screen, title: string) {
  await type('/leave');
  await type(KEY.enter);
  await waitFor(title);
  await tick(150);
}

/** Put the same laptop in a team someone else owns, so the user is only a member. */
async function asMember(w: World) {
  const owner = w.cloud.backendFor('u-owner');
  const team = await owner.createTeam('Other', 'Owner');
  await w.boss.joinTeam((await owner.createInvite(team.id)).code, 'Guest');
  return { owner, team };
}

describe('/leave', () => {
  it('is short for /team leave and takes nothing after it', () => {
    expect(parseInput('/leave')).toEqual(parseInput('/team leave'));
    expect(parseInput('/leave Acme')).toMatchObject({ kind: 'error' });
  });

  it('asks first, and a second Enter cancels', async () => {
    const w = await world(0);
    const screen = await w.mount(100);
    await askToLeave(screen, 'Close Acme for everyone?');
    expect(screen.frame()).toContain('cannot be undone');
    await screen.type(KEY.enter);
    await screen.waitFor('Ask your agent, or type / for commands');
    expect((await w.boss.getTeam(w.team.id))?.closedAt).toBeUndefined();
  });

  it('cancels on Esc', async () => {
    const w = await world(0);
    const screen = await w.mount(100);
    await askToLeave(screen, 'Close Acme for everyone?');
    await screen.type(KEY.down);
    await screen.type(KEY.esc);
    await screen.waitFor('Ask your agent, or type / for commands');
    expect((await w.boss.getTeam(w.team.id))?.closedAt).toBeUndefined();
  });

  it('closes the team when the owner confirms, and forgets it', async () => {
    const w = await world(0);
    const screen = await w.mount(100);
    await askToLeave(screen, 'Close Acme for everyone?');
    await screen.type(KEY.down);
    await screen.type(KEY.enter);
    await screen.waitFor('You closed Acme.');
    expect(screen.frame()).not.toContain('Back to Acme');
    expect(screen.frame()).not.toContain('Its owner closed it');
    expect((await w.cloud.backendFor('u-Ravi').getTeam(w.team.id))?.closedAt).toBeDefined();
    expect(w.holder.engine).toBeUndefined();
  });

  it('lets a member leave without closing the team', async () => {
    const w = await world(0);
    const { owner, team } = await asMember(w);
    w.store.useTeam(team.id, 'Other', 'Guest');
    const screen = await w.mount(100);
    await askToLeave(screen, 'Leave Other?');
    expect(screen.frame()).toContain('new invite code');
    await screen.type(KEY.down);
    await screen.type(KEY.enter);
    await screen.waitFor('You left Other.');
    expect((await owner.getTeam(team.id))?.closedAt).toBeUndefined();
    await expect(w.boss.getTeam(team.id)).rejects.toMatchObject({ code: 'permission-denied' });
    expect(w.store.settings().teamId).toBe('');
  });

  it('tells a member who has crewai open that the team is no longer active', async () => {
    const w = await world(0);
    const { owner, team } = await asMember(w);
    w.store.useTeam(team.id, 'Other', 'Guest');
    const screen = await w.mount(100);
    await owner.closeTeam(team.id);
    await screen.waitFor('Other is no longer active.');
    expect(screen.frame()).toContain('What should teammates call you?');
    expect(screen.frame()).not.toContain('Back to Other');
    expect(w.store.settings().teamId).toBe('');
    expect(w.holder.engine).toBeUndefined();
  });

  it('says the same to someone who starts crewai after it closed', async () => {
    const w = await world(0);
    const { owner, team } = await asMember(w);
    w.store.useTeam(team.id, 'Other', 'Guest');
    await owner.closeTeam(team.id);
    const ui = render(<App backend={w.boss} store={w.store} runner={fakeRunner([], (q) => q)} folder={process.cwd()} />);
    try {
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('Other is no longer active.'), { timeout: 4000 });
      expect(w.store.settings().teamId).toBe('');
    } finally {
      ui.unmount();
    }
  });

  it('removes a closed team from the list of teams to go back to', async () => {
    const w = await world(0);
    const { owner, team } = await asMember(w);
    w.store.useTeam(team.id, 'Other', 'Guest');
    w.store.switchAwayFromTeam();
    await owner.closeTeam(team.id);
    const ui = render(<App backend={w.boss} store={w.store} runner={fakeRunner([], (q) => q)} folder={process.cwd()} />);
    try {
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('Back to Other'), { timeout: 4000 });
      await tick(150);
      ui.stdin.write(KEY.enter);
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('Other is no longer active.'), { timeout: 4000 });
      expect(ui.lastFrame()).not.toContain('Back to Other');
      expect(w.store.settings().pastTeams).toEqual([]);
    } finally {
      ui.unmount();
    }
  });
});
