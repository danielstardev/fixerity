'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, getToken, setToken, type Me } from './api';

/* ---------- session ---------- */
interface Session {
  me: Me | null;
  loading: boolean;
  error: Error | null;
  signIn: (token: string) => Promise<Me>;
  signOut: () => void;
  reload: () => void;
}
const SessionCtx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const load = useCallback(async (): Promise<Me | null> => {
    if (!getToken()) {
      setMe(null);
      setLoading(false);
      return null;
    }
    try {
      const m = await api.me();
      setMe(m);
      setError(null);
      return m;
    } catch (e) {
      setMe(null);
      setError(e as Error);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Tokens live 15 minutes: exchange for a fresh one every 10 minutes while signed in.
  useEffect(() => {
    if (!me) return;
    const t = setInterval(() => {
      api.refresh().then((r) => setToken(r.token)).catch(() => undefined);
    }, 10 * 60_000);
    return () => clearInterval(t);
  }, [me]);

  const signIn = useCallback(
    async (token: string): Promise<Me> => {
      setToken(token);
      setLoading(true);
      const m = await load();
      if (!m) throw new Error('could not load your account');
      return m;
    },
    [load],
  );
  const signOut = useCallback(() => {
    setToken(null);
    setMe(null);
    window.location.assign('/login');
  }, []);

  return <SessionCtx.Provider value={{ me, loading, error, signIn, signOut, reload: () => void load() }}>{children}</SessionCtx.Provider>;
}

export function useSession(): Session {
  const s = useContext(SessionCtx);
  if (!s) throw new Error('SessionProvider is missing');
  return s;
}

/* ---------- data loading with optional polling ---------- */
export interface ApiState<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Loads data from the API. With `pollMs`, re-fetches on that interval so server-driven state
 * (pipeline stage, proposal status, deadlines) stays truthful without any client-side guessing.
 */
export function useApi<T>(fn: () => Promise<T>, deps: unknown[], opts: { pollMs?: number; enabled?: boolean } = {}): ApiState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const enabled = opts.enabled ?? true;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const load = useCallback(async () => {
    // a switched-off loader has nothing to ask for: a reload() or a late timer tick must not call the API
    if (!enabledRef.current) return;
    try {
      const d = await fnRef.current();
      setData(d);
      setError(null);
    } catch (e) {
      setError(e as Error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      // whatever the last call reported belongs to something that is no longer asked for
      setError(null);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void load();
    if (!opts.pollMs) return;
    const t = setInterval(() => {
      if (alive && document.visibilityState !== 'hidden') void load();
    }, opts.pollMs);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [enabled, opts.pollMs, load, ...deps]);

  return { data, error, loading, reload: () => void load() };
}

/* ---------- one user action (button click / form submit) ---------- */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(e as Error);
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, clear: () => setError(null) };
}
