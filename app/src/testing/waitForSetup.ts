// Screen tests wait for text to appear with vi.waitFor, whose default limit is 1 second. A busy CI machine
// (GitHub's Windows runner) can take longer than that to redraw, which made tests fail without any bug. Waits still
// finish as soon as the text appears, so a longer limit only matters when the machine is slow.
import { vi } from 'vitest';

const original = vi.waitFor.bind(vi);
type Options = Parameters<typeof vi.waitFor>[1];
const patched = ((cb: Parameters<typeof vi.waitFor>[0], options?: Options) => {
  const o = typeof options === 'number' ? { timeout: options } : options ?? {};
  return original(cb, { interval: 50, ...o, timeout: Math.max(10_000, o.timeout ?? 0) });
}) as typeof vi.waitFor;
vi.waitFor = patched;
