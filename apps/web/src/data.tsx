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

/** Refused requests can mean that the session ended, the role changed, or this page is old. */
function noticeAccess(error: unknown): void {
  if (error instanceof ApiError && [401, 403, 409].includes(error.status)) void refreshState();
}
export const refreshState = (): Promise<void> => queryClient.invalidateQueries({ queryKey: STATE });

/** Like `refreshState`, but it fails when the new state could not be read. */
export async function reloadState(): Promise<void> {
  await refreshState();
  const error = queryClient.getQueryState(STATE)?.error;
  if (error) throw error;
}

/** After a sign-out. The session is gone, also when the next answer does not arrive. */
export async function forgetUser(): Promise<void> {
  await queryClient.cancelQueries({ queryKey: STATE });
  queryClient.setQueryData<State>(STATE, { step: 'signed_out', user: null, hasRecoveryKey: null });
  queryClient.removeQueries({ queryKey: ['read'] });
}

const RETRY_MS = 5_000;
/** The controller is away or has a problem. Other errors stay the same when asked again. */
const isOutage = (error: unknown): boolean =>
  !(error instanceof ApiError) || error.status === 0 || error.status >= 500;

/** TanStack forgets an error as soon as it tries again. Keep it on the screen until there is an answer. */
function useSteady<T extends { error: Error | null; isPending: boolean }>(query: T) {
  const [last, setLast] = useState<Error | null>(null);
  const error = query.error ?? (query.isPending ? last : null);
  if (error !== last) setLast(error);
  return { error, isPending: query.isPending && !error };
}

/** Who is using this tab. Asked again often, because a session can end at any time. */
export function useAppState() {
  const query = useQuery({
    queryKey: STATE,
    queryFn: () => request<State>('GET', '/api/state'),
    refetchInterval: ({ state }) => (state.error ? RETRY_MS : 30_000),
    refetchOnWindowFocus: 'always',
  });
  return { data: query.data, error: useSteady(query).error };
}

export const UserContext = createContext<NonNullable<State['user']>>({ email: '', role: 'viewer' });
export const useUser = () => useContext(UserContext);

/** Reads from the API. The answers are kept for each user, so nobody sees those of another user. */
export function useRead<T>(
  path: string, pollMs: (data: T | undefined) => number | false = () => false, { enabled = true }: { enabled?: boolean } = {},
) {
  const { email, role } = useUser();
  const query = useQuery({
    queryKey: ['read', email, role, path],
    queryFn: () => request<T>('GET', path),
    enabled,
    refetchInterval: ({ state }) => {
      if (state.error) return isOutage(state.error) ? RETRY_MS : false;
      return pollMs(state.data);
    },
  });
  return { data: query.data, dataUpdatedAt: query.dataUpdatedAt, ...useSteady(query) };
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
