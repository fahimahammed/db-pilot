import { useState } from 'react';
import { request, type State } from './api.ts';
import { queryClient, refreshState, useAppState, UserContext, useSubmit } from './data.tsx';
import { Access } from './pages/Access.tsx';
import { AddServer } from './pages/AddServer.tsx';
import { OperationPage, Operations } from './pages/Operations.tsx';
import { Servers } from './pages/Servers.tsx';
import { Setup, SignIn } from './pages/SignIn.tsx';
import { BackupCodes, Enroll, Verify } from './pages/TwoFactor.tsx';
import { Link, usePath } from './router.tsx';
import { Button, ErrorNote, Loading, Note, Page } from './ui.tsx';

export function App() {
  const { data: state, error } = useAppState();
  const [restart, setRestart] = useState(false);
  // Kept here, so that they stay on the screen when the state changes to signed in.
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);

  if (backupCodes) {
    const onStored = () => {
      setBackupCodes(null);
      void refreshState();
    };
    return <BackupCodes codes={backupCodes} onStored={onStored} />;
  }
  if (!state) {
    return (
      <main className="mx-auto max-w-md px-4 py-12">
        <h1 className="sr-only">dbpilot</h1>
        {error ? <ErrorNote>{error.message}</ErrorNote> : <Loading />}
      </main>
    );
  }
  if (state.step === 'setup') return <Setup />;
  if (state.step === 'signed_in' && state.user) {
    return <Console key={state.user.email} user={state.user} hasRecoveryKey={state.hasRecoveryKey} offline={error} />;
  }
  if (state.step === 'signed_out' || restart) return <SignIn onDone={() => setRestart(false)} />;
  if (state.step === 'enroll_2fa') return <Enroll key={state.user?.email} onCodes={setBackupCodes} />;
  return <Verify onRestart={() => setRestart(true)} />;
}

interface ConsoleProps {
  user: NonNullable<State['user']>;
  hasRecoveryKey: boolean | null;
  offline: Error | null;
}

function Console({ user, hasRecoveryKey, offline }: ConsoleProps) {
  const path = usePath();
  const isOwner = user.role === 'owner';
  const { busy, error, submit: signOut } = useSubmit(async () => {
    await request('DELETE', '/api/session');
    await refreshState();
    queryClient.removeQueries({ queryKey: ['read'] });
  });
  const tabs = [['/servers', 'Servers'], ['/operations', 'Operations'], ...(isOwner ? [['/users', 'Users']] : [])] as const;
  const section = path === '/' ? '/servers' : path;
  return (
    <UserContext value={user}>
      <a href="#content" className="sr-only focus:not-sr-only focus:absolute focus:bg-white focus:p-3 focus:text-slate-900">Skip to content</a>
      <header className="border-b border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <span className="font-semibold text-teal-800 dark:text-teal-300">dbpilot</span>
          <nav aria-label="Main" className="flex flex-wrap gap-x-4">
            {tabs.map(([to = '', label]) => (
              <Link key={to} to={to} aria-current={section.startsWith(to) ? 'page' : undefined}
                className="py-2 text-sm font-medium aria-[current=page]:underline aria-[current=page]:decoration-2 aria-[current=page]:underline-offset-8">
                {label}
              </Link>
            ))}
          </nav>
          <div className="flex flex-wrap items-center gap-3 text-sm sm:ml-auto">
            <span className="break-all">{`${user.email} (${user.role})`}</span>
            <Button secondary busy={busy} onClick={() => void signOut()}>Sign out</Button>
          </div>
        </div>
      </header>
      <main id="content" tabIndex={-1} className="mx-auto max-w-4xl space-y-6 px-4 py-8 outline-none">
        <ErrorNote>{error}</ErrorNote>
        {offline && !path.startsWith('/operations') && <ErrorNote>{offline.message}</ErrorNote>}
        {hasRecoveryKey === false && (
          <Note tone="warn">
            If <code>master.key</code> is lost, nobody can read the stored secrets.{' '}
            <Link to="/users" className="font-medium underline">Create a recovery key</Link>
          </Note>
        )}
        <Route key={path} path={path} isOwner={isOwner} hasRecoveryKey={hasRecoveryKey ?? false} />
      </main>
    </UserContext>
  );
}

function Route({ path, isOwner, hasRecoveryKey }: { path: string; isOwner: boolean; hasRecoveryKey: boolean }) {
  if (path === '/' || path === '/servers') return <Servers />;
  if (path === '/operations') return <Operations />;
  const id = /^\/operations\/([^/]+)$/.exec(path)?.[1];
  if (id) return <OperationPage id={id} />;
  if (isOwner && path === '/servers/add') return <AddServer />;
  if (isOwner && path === '/users') return <Access hasRecoveryKey={hasRecoveryKey} />;
  return <Page title="Page not found"><p><Link to="/servers" className="underline">Go to servers</Link></p></Page>;
}
