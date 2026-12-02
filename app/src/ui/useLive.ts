import { useCallback, useRef, useState } from 'react';

/**
 * State that key handlers read and change between redraws. Ink can deliver several keys before React redraws (a
 * slow machine, fast typing, a test writing keys quickly); with plain useState each handler would see the text as
 * of the last redraw and the second key would overwrite the first. Here every change lands in a ref at once, and
 * the component redraws from it.
 */
/**
 * Like useState, plus a getter that key handlers use to read the latest value even before the redraw.
 * `const [sel, setSel, getSel] = useLiveState(0)`.
 */
export function useLiveState<T>(initial: T): [T, (v: T | ((prev: T) => T)) => void, () => T] {
  const ref = useRef(initial);
  const [, redraw] = useState(0);
  const get = useCallback(() => ref.current, []);
  const set = useCallback((v: T | ((prev: T) => T)) => {
    ref.current = typeof v === 'function' ? (v as (prev: T) => T)(ref.current) : v;
    redraw((n) => n + 1);
  }, []);
  return [ref.current, set, get];
}

export function useLive<T extends object>(initial: T): [() => T, (patch: Partial<T>) => void] {
  const ref = useRef(initial);
  const [, redraw] = useState(0);
  const get = useCallback(() => ref.current, []);
  const set = useCallback((patch: Partial<T>) => {
    ref.current = { ...ref.current, ...patch };
    redraw((n) => n + 1);
  }, []);
  return [get, set];
}
