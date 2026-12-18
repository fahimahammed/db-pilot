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
import { Button, ErrorNote, Loading, Logo, Note, Page, Wordmark } from './ui.tsx';

const ROLE_NAME = { owner: 'Owner', operator: 'Operator', viewer: 'Viewer' } as const;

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
        <h1><Logo className="h-8" /></h1>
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
      <a href="#content" className="sr-only focus:not-sr-only focus:absolute focus:z-10 focus:bg-white focus:p-3 focus:text-slate-900">Skip to content</a>
      <div className="min-h-screen lg:grid lg:grid-cols-[240px_minmax(0,1fr)]">
        <header className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-slate-200 bg-slate-100 px-4 py-3 lg:sticky lg:top-0 lg:h-screen lg:flex-col lg:flex-nowrap lg:items-stretch lg:gap-0 lg:border-r lg:border-b-0 lg:px-3 lg:py-4 dark:border-white/8 dark:bg-[#0f0f10]">
          <div className="lg:flex lg:h-10 lg:items-center lg:px-3"><Wordmark online={!offline} /></div>
          <nav aria-label="Main" className="flex flex-wrap gap-1 lg:mt-6 lg:flex-col lg:gap-0.5">
            {tabs.map(([to = '', label]) => (
              <Link key={to} to={to} aria-current={section.startsWith(to) ? 'page' : undefined}
                className="flex h-9 items-center rounded-lg px-3 text-sm font-medium text-slate-600 transition-colors duration-150 ease-out hover:bg-slate-200/70 hover:text-slate-900 aria-[current=page]:bg-white aria-[current=page]:text-slate-900 aria-[current=page]:shadow-[0_1px_2px_rgba(0,0,0,0.06)] aria-[current=page]:ring-1 aria-[current=page]:ring-slate-200 dark:text-slate-400 dark:hover:bg-white/6 dark:hover:text-slate-100 dark:aria-[current=page]:bg-slate-800 dark:aria-[current=page]:text-slate-100 dark:aria-[current=page]:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] dark:aria-[current=page]:ring-white/8">
                {label}
              </Link>
            ))}
          </nav>
          <div className="flex flex-wrap items-center gap-3 text-sm sm:ml-auto lg:mt-auto lg:ml-0 lg:block lg:space-y-3 lg:border-t lg:border-slate-200 lg:px-3 lg:pt-4 lg:dark:border-white/8">
            <p className="min-w-0">
              <span className="block break-all text-slate-900 dark:text-slate-100">{user.email}</span>
              <span className="block text-slate-600 dark:text-slate-400">{ROLE_NAME[user.role]}</span>
            </p>
            <Button secondary busy={busy} onClick={() => void signOut()}>Sign out</Button>
          </div>
        </header>
        <main id="content" tabIndex={-1} className="w-full max-w-5xl space-y-6 px-4 py-8 outline-none sm:px-8 lg:py-10">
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
      </div>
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
