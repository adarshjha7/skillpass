import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { session } from './api';

export interface LiveEvent {
  id: string;
  type: string;
  refs: Record<string, string | undefined>;
  occurredAt: string;
}
type Listener = (e: LiveEvent) => void;

const Ctx = createContext<{ subscribe: (l: Listener) => () => void; connected: boolean }>({ subscribe: () => () => undefined, connected: false });

/** One Server-Sent Events connection per tab; pages subscribe and refetch when something relevant changes. */
export function LiveProvider({ children }: { children: ReactNode }) {
  const listeners = useRef(new Set<Listener>());
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!session.token) return;
    const es = new EventSource(`/api/activity/stream?token=${encodeURIComponent(session.token)}`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener('change', (m) => {
      const e = JSON.parse((m as MessageEvent).data) as LiveEvent;
      listeners.current.forEach((l) => l(e));
    });
    return () => es.close();
  }, []);
  return <Ctx.Provider value={{ subscribe: (l) => (listeners.current.add(l), () => listeners.current.delete(l)), connected }}>{children}</Ctx.Provider>;
}

export const useLiveStatus = () => useContext(Ctx).connected;

/** Call `onChange` (debounced) whenever a live event matches `filter`. */
export function useLive(filter: (e: LiveEvent) => boolean, onChange: () => void) {
  const { subscribe } = useContext(Ctx);
  const f = useRef(filter);
  const cb = useRef(onChange);
  f.current = filter;
  cb.current = onChange;
  useEffect(() => {
    // Each service updates its own read model a moment after the event; fetch soon, then re-check once
    // so the page settles on the final state even if the first fetch raced the owning service.
    let t: ReturnType<typeof setTimeout> | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const off = subscribe((e) => {
      if (!f.current(e)) return;
      clearTimeout(t);
      clearTimeout(settle);
      t = setTimeout(() => cb.current(), 250);
      settle = setTimeout(() => cb.current(), 2000);
    });
    return () => {
      off();
      clearTimeout(t);
      clearTimeout(settle);
    };
  }, [subscribe]);
}
