import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseInput } from '../commands.js';
import { KEY, cleanupWorlds, tick, world } from '../testing/uiWorld.js';

afterEach(cleanupWorlds);

describe('/invite', () => {
  it('is short for /team invite and takes nothing after it', () => {
    expect(parseInput('/invite')).toEqual(parseInput('/team invite'));
    expect(parseInput('  /INVITE  ')).toMatchObject({ kind: 'team', sub: 'invite' });
    expect(parseInput('/invite @ravi')).toMatchObject({ kind: 'error' });
  });

  it('shows a code with one Enter', async () => {
    const w = await world(0);
    const { type, waitFor } = await w.mount(100);
    await type('/invite');
    await type(KEY.enter);
    await waitFor('Invite code');
  });

  it('is refused for someone who is not a manager', async () => {
    const w = await world(0);
    const { holder } = w;
    await w.mount(100);
    const ravi = w.cloud.backendFor('u-Ravi');
    await expect(ravi.createInvite(holder.engine!.state.team!.id)).rejects.toMatchObject({ code: 'permission-denied' });
  });
});

describe('/team switch', () => {
  it('goes to the team screen, keeps the membership, and can go back', async () => {
    const w = await world(0);
    const { type, waitFor, frame } = await w.mount(100);
    await type('/team switch');
    await type(KEY.enter);
    await waitFor('Back to Acme');
    expect(frame()).toContain('Join a team');
    expect(frame()).toContain('Create a team');
    expect(w.holder.engine).toBeUndefined();
    expect((await w.boss.getTeam(w.team.id))?.name).toBe('Acme');

    await tick(150);
    await type(KEY.enter); // "Back to Acme" is first
    await waitFor('Ask your agent, or type / for commands');
    expect(w.holder.engine!.state.team!.id).toBe(w.team.id);
  });

  it('can create another team, then offers the old one on the next switch', async () => {
    const w = await world(0);
    const { type, waitFor, frame } = await w.mount(100);
    await type('/team switch');
    await type(KEY.enter);
    await waitFor('Back to Acme');
    await tick(150);
    await type(KEY.down);
    await type(KEY.down);
    await type(KEY.enter); // Create a team
    await waitFor('What should teammates call you?');
    await tick(150);
    await type('Boss');
    await type(KEY.enter);
    await waitFor('Name your team');
    await tick(150);
    await type('Second');
    await type(KEY.enter);
    await waitFor('Ask your agent, or type / for commands');
    expect(w.holder.engine!.state.team!.name).toBe('Second');

    await tick(150);
    await type('/team switch');
    await type(KEY.enter);
    await waitFor('Back to Second');
    expect(frame()).toContain('Back to Acme');
  });

  it('drops a past team the person was removed from', async () => {
    const w = await world(0);
    const { type, waitFor, frame } = await w.mount(100);
    vi.spyOn(w.boss, 'getTeam').mockResolvedValue(null);
    await type('/team switch');
    await type(KEY.enter);
    await waitFor('Back to Acme');
    await tick(150);
    await type(KEY.enter);
    await waitFor('Acme no longer exists.');
    expect(frame()).not.toContain('Back to Acme');
  });

  it('does not switch when something follows the command', async () => {
    const w = await world(0);
    const { type, waitFor, frame } = await w.mount(100);
    await type('/team switch Other');
    await type(KEY.enter);
    await waitFor('on its own');
    expect(frame()).not.toContain('Back to Acme');
    expect(w.holder.engine!.state.team!.id).toBe(w.team.id);
  });
});
