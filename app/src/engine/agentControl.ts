import { pickAgent } from '../agents.js';
import type { EngineCore } from './core.js';

/** Which coding agent this laptop answers with, and the `/agent` command. */
export class AgentControl {
  private lastDetect = 0;

  constructor(private c: EngineCore) {}

  /** Detect installed agents (at most every 30 seconds unless forced) and pick one. */
  async refresh(force = false): Promise<void> {
    if (!force && this.c.now() - this.lastDetect < 30_000) return;
    this.lastDetect = this.c.now();
    const available = await this.c.d.runner.detect();
    const pref = this.c.d.store.settings().agent;
    const { agent, fellBack } = pickAgent(pref, available);
    const changed = agent !== this.c.state.agent;
    this.c.emit({ available, agent, pref });
    if (fellBack && changed && this.c.session) this.c.log('system', '', `${pref} isn't available here, so crewai is using ${agent}.`, `fb:${pref}:${agent}`);
    if (changed) void this.c.heartbeat();
  }

  async command(name?: string): Promise<void> {
    if (!name) {
      const s = this.c.state;
      this.c.sys(`Using ${s.agent ?? 'no agent'} (setting: ${s.pref}). Installed: ${s.available.join(', ') || 'none'}. Change with /agent codex, /agent claude or /agent auto.`);
      return;
    }
    if (name !== 'codex' && name !== 'claude' && name !== 'auto') {
      this.c.sys('Choose codex, claude or auto.');
      return;
    }
    await this.refresh(true);
    if (name !== 'auto' && !this.c.state.available.includes(name)) {
      this.c.sys(`${name} isn't installed on this laptop.`);
      return;
    }
    this.c.d.store.saveSettings({ agent: name });
    await this.refresh(true);
    this.c.sys(`Now using ${this.c.state.agent ?? 'no agent'}.`);
  }
}
