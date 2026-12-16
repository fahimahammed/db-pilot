import { type ReactNode, useState } from 'react';
import { request } from '../api.ts';
import { refreshState, useSubmit } from '../data.tsx';
import { Button, Card, ErrorNote, Field, Page } from '../ui.tsx';

const PASSWORD_HINT = 'At least 12 characters';

export const Narrow = ({ title, children }: { title: string; children: ReactNode }) => (
  <main className="mx-auto max-w-md px-4 py-12">
    <p className="mb-6 font-semibold text-teal-800 dark:text-teal-300">dbpilot</p>
    <Page title={title}><Card>{children}</Card></Page>
  </main>
);

export function Setup() {
  const [setupCode, setSetupCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/setup', { setupCode: setupCode.trim(), email, password });
    await refreshState();
  });
  return (
    <Narrow title="Set up dbpilot">
      <p>Create the first owner. The setup code is in the terminal where dbpilot was started.</p>
      <form className="space-y-4" onSubmit={submit}>
        <Field label="Setup code" value={setupCode} onValue={setSetupCode} autoComplete="off" />
        <Field label="Email" type="email" value={email} onValue={setEmail} autoComplete="username" />
        <Field label="Password" type="password" value={password} onValue={setPassword}
          autoComplete="new-password" minLength={12} hint={PASSWORD_HINT} />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy}>Create owner</Button>
      </form>
    </Narrow>
  );
}

export function SignIn({ onDone }: { onDone(): void }) {
  const [invited, setInvited] = useState(false);
  return invited
    ? <Invite onDone={onDone} onBack={() => setInvited(false)} />
    : <Password onDone={onDone} onInvite={() => setInvited(true)} />;
}

function Password({ onDone, onInvite }: { onDone(): void; onInvite(): void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/session', { email, password });
    await refreshState();
    onDone();
  });
  return (
    <Narrow title="Sign in">
      <form className="space-y-4" onSubmit={submit}>
        <Field label="Email" type="email" value={email} onValue={setEmail} autoComplete="username" />
        <Field label="Password" type="password" value={password} onValue={setPassword} autoComplete="current-password" />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy}>Sign in</Button>
      </form>
      <Button secondary onClick={onInvite}>I have an invite code</Button>
    </Narrow>
  );
}

function Invite({ onDone, onBack }: { onDone(): void; onBack(): void }) {
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/invites/accept', { code: code.trim(), password });
    await refreshState();
    onDone();
  });
  return (
    <Narrow title="Use your invite code">
      <form className="space-y-4" onSubmit={submit}>
        <Field label="Invite code" value={code} onValue={setCode} autoComplete="off" />
        <Field label="Password" type="password" value={password} onValue={setPassword}
          autoComplete="new-password" minLength={12} hint={PASSWORD_HINT} />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy}>Save password</Button>
      </form>
      <Button secondary onClick={onBack}>Back to sign in</Button>
    </Narrow>
  );
}
