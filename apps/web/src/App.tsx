import { Alerts } from './pages/Alerts.tsx';
import { Logs } from './pages/Logs.tsx';
import { Component, type ReactNode, useState } from 'react';
import { request, type State } from './api.ts';
import { forgetUser, refreshState, useAppState, UserContext, useSubmit, useUser } from './data.tsx';
import { type OneTime, OneTimeContext, OneTimePage } from './one-time.tsx';
import { Access } from './pages/Access.tsx';
import { AddServer } from './pages/AddServer.tsx';
import { BackupPage, Backups, SetUpBackups } from './pages/Backups.tsx';
import { DatabasePage } from './pages/Database.tsx';
import { CreateDatabase, Databases } from './pages/Databases.tsx';
import { Dns } from './pages/Dns.tsx';
import { OperationPage, Operations } from './pages/Operations.tsx';
import { Servers } from './pages/Servers.tsx';
import { Setup, SignIn } from './pages/SignIn.tsx';
import { Enroll, Verify } from './pages/TwoFactor.tsx';
import { Link, usePath } from './router.tsx';
import { Button, ErrorNote, Loading, Note, Page } from './ui.tsx';

export function App() {
  // Asked for here, so that it stays up to date while a secret is shown.
  const state = useAppState();
  const [secret, setSecret] = useState<OneTime | null>(null);
  if (secret) return <OneTimePage secret={secret} onStored={() => setSecret(null)} />;
  return <OneTimeContext value={setSecret}><Main {...state} /></OneTimeContext>;
}

/** Without this, an error while drawing leaves an empty screen. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { broken: boolean }> {
  override state = { broken: false };

  static getDerivedStateFromError() {
    return { broken: true };
  }

  override render() {
    if (!this.state.broken) return this.props.children;
    return (
      <main className="mx-auto max-w-md space-y-4 px-4 py-12">
        <h1 className="text-2xl font-semibold">dbpilot</h1>
        <ErrorNote>This page stopped working. It may be older than the controller. Nothing on your servers was changed by this.</ErrorNote>
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </main>
    );
  }
}

function Main({ data: state, error }: ReturnType<typeof useAppState>) {
  const [restart, setRestart] = useState(false);
  // Stays true until a sign-out, so that an ended session can be explained.
  const [wasSignedIn, setWasSignedIn] = useState(false);
  if (state?.step === 'signed_in' && !wasSignedIn) setWasSignedIn(true);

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
    const onSignOut = async () => {
      await forgetUser();
      setWasSignedIn(false);
    };
    return (
      <Console key={state.user.email} user={state.user} hasRecoveryKey={state.hasRecoveryKey}
        offline={error} onSignOut={onSignOut} />
    );
  }
  if (state.step === 'signed_out' || restart) {
    return <SignIn ended={wasSignedIn && !restart} onDone={() => setRestart(false)} />;
  }
  if (state.step === 'enroll_2fa') return <Enroll key={state.user?.email} />;
  return <Verify onRestart={() => setRestart(true)} />;
}

interface ConsoleProps {
  user: NonNullable<State['user']>;
  hasRecoveryKey: boolean | null;
  offline: Error | null;
  onSignOut(): Promise<void>;
}

function Console({ user, hasRecoveryKey, offline, onSignOut }: ConsoleProps) {
  const path = usePath();
  const isOwner = user.role === 'owner';
  const { busy, error, submit: signOut } = useSubmit(async () => {
    await request('DELETE', '/api/session');
    await onSignOut();
    void refreshState();
  });
  const tabs = [['/servers', 'Servers'], ['/databases', 'Databases'], ['/backups', 'Backups'], ['/operations', 'Operations'], ['/alerts', 'Alerts'], ['/logs', 'Logs'], ...(isOwner ? [['/dns', 'DNS'], ['/users', 'Users']] : [])] as const;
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
  const { role } = useUser();
  if (path === '/' || path === '/servers') return <Servers />;
  if (path === '/operations') return <Operations />;
  const id = /^\/operations\/([^/]+)$/.exec(path)?.[1];
  if (id) return <OperationPage id={id} />;
  if (path === '/databases') return <Databases />;
  if (role !== 'viewer' && path === '/create-database') return <CreateDatabase />;
  const database = /^\/databases\/([a-z][a-z0-9-]*)$/.exec(path)?.[1];
  if (database) return <DatabasePage name={database} />;
  if (path === '/backups') return <Backups />;
  if (path === '/alerts') return <Alerts />;
  if (path === '/logs') return <Logs />;
  const source = /^\/backups\/([\w-]+)$/.exec(path)?.[1];
  if (source) return <BackupPage id={source} />;
  const unsaved = /^\/set-up-backups\/([a-z][a-z0-9-]*)$/.exec(path)?.[1];
  if (isOwner && unsaved) return <SetUpBackups name={unsaved} />;
  if (isOwner && path === '/dns') return <Dns />;
  if (isOwner && path === '/servers/add') return <AddServer />;
  if (isOwner && path === '/users') return <Access hasRecoveryKey={hasRecoveryKey} />;
  return <Page title="Page not found"><p><Link to="/servers" className="underline">Go to servers</Link></p></Page>;
}
