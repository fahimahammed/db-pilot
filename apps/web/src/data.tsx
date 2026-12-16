import { QueryCache, QueryClient, useQuery } from '@tanstack/react-query';
import { createContext, type FormEvent, useContext, useRef, useState } from 'react';
import { ApiError, request, type State } from './api.ts';

const STATE = ['state'];

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (query.queryKey[0] !== STATE[0]) noticeAccess(error);
    },
  }),
  // 'always': the controller is often on localhost, which works without internet.
  defaultOptions: { queries: { retry: false, networkMode: 'always' } },
});

/** Refused requests can mean that the session ended or the role changed. */
function noticeAccess(error: unknown): void {
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) void refreshState();
}
export const refreshState = (): Promise<void> => queryClient.invalidateQueries({ queryKey: STATE });

/** Who is using this tab. Asked again often, because a session can end at any time. */
export const useAppState = () =>
  useQuery({
    queryKey: STATE,
    queryFn: () => request<State>('GET', '/api/state'),
    refetchInterval: 30_000,
    refetchOnWindowFocus: 'always',
  });

export const UserContext = createContext<NonNullable<State['user']>>({ email: '', role: 'viewer' });
export const useUser = () => useContext(UserContext);

/** Reads from the API. The answers are kept for each user, so nobody sees those of another user. */
export function useRead<T>(path: string, pollMs: (data: T | undefined) => number | false = () => false) {
  const { email, role } = useUser();
  return useQuery({
    queryKey: ['read', email, role, path],
    queryFn: () => request<T>('GET', path),
    refetchInterval: (query) => pollMs(query.state.data),
  });
}
export const refreshReads = (): Promise<void> => queryClient.invalidateQueries({ queryKey: ['read'] });

/**
 * Runs one request at a time and keeps its error. Not a TanStack mutation, because those keep
 * what was sent, and that can be a password or a private key.
 */
export function useSubmit(work: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);

  const submit = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      noticeAccess(cause);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, error, submit };
}
