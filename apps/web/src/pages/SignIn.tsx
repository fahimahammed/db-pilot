import { useState } from 'react';
import { request } from '../api.ts';
import { refreshState, useSubmit } from '../data.tsx';
import { Button, CONTROL, ErrorNote, Field, Narrow, Note, PasswordField, TEXT_BUTTON } from '../ui.tsx';

const PASSWORD_HINT = 'At least 12 characters';

export function Setup() {
  const [setupCode, setSetupCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/setup', { setupCode: setupCode.trim(), email, password });
    await refreshState();
  });
  return (
    <Narrow title="Set up dbpilot" intro="Create the first owner. You set up two-factor sign-in next">
      <form className="space-y-5" onSubmit={submit}>
        <Field label="Setup code" value={setupCode} onValue={setSetupCode} autoComplete="off"
          className={`${CONTROL} font-mono`}
          hint="Shown once, to whoever started dbpilot on the control server" />
        <Field label="Email" type="email" value={email} onValue={setEmail} autoComplete="username" />
        <PasswordField label="Password" value={password} onValue={setPassword}
          autoComplete="new-password" minLength={12} hint={PASSWORD_HINT} />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy} busyText="Creating the owner…" wide>Create owner</Button>
      </form>
    </Narrow>
  );
}

export function SignIn({ ended, onDone }: { ended: boolean; onDone(): void }) {
  const [invited, setInvited] = useState(false);
  return invited
    ? <Invite onDone={onDone} onBack={() => setInvited(false)} />
    : <Password ended={ended} onDone={onDone} onInvite={() => setInvited(true)} />;
}

function Password({ ended, onDone, onInvite }: { ended: boolean; onDone(): void; onInvite(): void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/session', { email, password });
    await refreshState();
    onDone();
  });
  return (
    <Narrow title="Sign in" intro="Use the email and password of your dbpilot account">
      {ended && <Note tone="plain">Your session ended. Sign in again to continue.</Note>}
      <form className="space-y-5" onSubmit={submit}>
        <Field label="Email" type="email" value={email} onValue={setEmail} autoComplete="username" />
        <PasswordField label="Password" value={password} onValue={setPassword} autoComplete="current-password" />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy} busyText="Signing in…" wide>Sign in</Button>
      </form>
      <div className="space-y-4 border-t border-slate-200 pt-6 text-sm dark:border-white/8">
        <p className="text-slate-600 dark:text-slate-400">
          Invited by an owner?{' '}<button type="button" className={TEXT_BUTTON} onClick={onInvite}>I have an invite code</button>
        </p>
        <details className="group">
          <summary className="cursor-pointer list-none font-medium text-slate-700 marker:hidden hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100">
            <span className="inline-flex items-center gap-2">
              Cannot sign in?
              <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 transition-transform duration-150 ease-out group-open:rotate-180">
                <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
          </summary>
          <p className="mt-3 text-slate-600 dark:text-slate-400">
            Ask an owner of your dbpilot for a new invite code. It resets your password and your 2FA.
          </p>
        </details>
      </div>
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
    <Narrow title="Use your invite code" intro="Choose your password. You set up two-factor sign-in next">
      <form className="space-y-5" onSubmit={submit}>
        <Field label="Invite code" value={code} onValue={setCode} autoComplete="off" className={`${CONTROL} font-mono`}
          hint="From the owner who invited you. It works once" />
        <PasswordField label="Password" value={password} onValue={setPassword}
          autoComplete="new-password" minLength={12} hint={PASSWORD_HINT} />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy} busyText="Saving…" wide>Save password</Button>
      </form>
      <p className="border-t border-slate-200 pt-5 text-sm dark:border-white/8">
        <button type="button" className={TEXT_BUTTON} onClick={onBack}>Back to sign in</button>
      </p>
    </Narrow>
  );
}
