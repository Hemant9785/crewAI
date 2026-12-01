import { runThreadContract } from './testing/threadContract.js';
import { runContract } from './testing/contract.js';
import { MemoryStore } from './memoryBackend.js';
import { usageMonth, type Account, type Billing } from './types.js';

runContract('memory', () => {
  const clock = { t: 1_000_000 };
  const store = new MemoryStore(() => clock.t);
  let n = 0;
  return {
    user: async () => store.backendFor(`u${++n}`),
    setBilling: async (teamId: string, b: Billing | null) => store.setBilling(teamId, b),
    setUsage: async (teamId: string, q: number) => void store.usage.set(`${teamId}/${usageMonth(clock.t)}`, q),
    setAccount: async (uid: string, a: Account | null) => store.setAccount(uid, a),
    advance: (ms: number) => {
      clock.t += ms;
    },
  };
});

runThreadContract('memory', () => {
  const store = new MemoryStore();
  let n = 0;
  return {
    user: async () => store.backendFor(`t${++n}`),
    setBilling: async (teamId: string, b: Billing | null) => store.setBilling(teamId, b),
    setUsage: async () => {},
  };
});
