import { ControllerUpdate } from './ControllerUpdate.tsx';
import type { Role } from '@dbpilot/core';
import { useRef, useState } from 'react';
import { request, type User } from '../api.ts';
import { refreshReads, useRead, useSubmit } from '../data.tsx';
import { type OneTime, useShowOnce } from '../one-time.tsx';
import { Badge, Button, Card, CONTROL, ErrorNote, Field, FocusNote, Labeled, Loading, Page } from '../ui.tsx';

const ROLE_HELP: Record<Role, string> = {
  viewer: 'Can look at everything, but change nothing',
  operator: 'Can also check servers and run operations',
  owner: 'Can do everything, including adding servers and users',
};

export function Access({ hasRecoveryKey }: { hasRecoveryKey: boolean }) {
  const users = useRead<{ users: User[] }>('/api/users');
  return (
    <Page title="Users">
      <ErrorNote>{users.error?.message}</ErrorNote>
      {users.isPending && <Loading />}
      {users.data && (
        <Card>
          <table className="w-full text-left text-sm">
            <caption className="sr-only">All users</caption>
            <thead>
              <tr><th scope="col" className="py-2 pr-3">Email</th><th scope="col" className="pr-3">Role</th><th scope="col">Status</th></tr>
            </thead>
            <tbody>
              {users.data.users.map((user) => (
                <tr key={user.id} className="border-t border-slate-200 dark:border-slate-700">
                  <td className="py-2 pr-3 break-all">{user.email}</td>
                  <td className="pr-3">{user.role}</td>
                  <td className="py-2">
                    <Badge tone={user.ready ? 'good' : 'plain'}>{user.ready ? 'Active' : 'Invited'}</Badge>
                    {!user.ready && <NewInvite user={user} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <InviteUser />
      <RecoveryKey exists={hasRecoveryKey} />
      <ControllerUpdate />
    </Page>
  );
}

const inviteFor = (email: string, code: string): OneTime => ({
  title: 'Send the invite code',
  text: `Send this code to ${email}. It works once, within 7 days. They open this console and choose “I have an invite code”.`,
  secrets: [code],
});

/** For a code that was lost or is too old. The old one stops working. */
function NewInvite({ user: { id, email } }: { user: User }) {
  const showOnce = useShowOnce();
  const { busy, error, submit } = useSubmit(async () => {
    const { inviteCode } = await request<{ inviteCode: string }>('POST', `/api/users/${encodeURIComponent(id)}/reset`);
    showOnce(inviteFor(email, inviteCode));
  });
  return (
    <>
      <button type="button" aria-disabled={busy || undefined}
        className="mt-1 block min-h-6 cursor-pointer text-left underline" onClick={() => void submit()}>
        New invite code<span className="sr-only"> for {email}</span>
      </button>
      <ErrorNote>{error}</ErrorNote>
    </>
  );
}

function InviteUser() {
  const showOnce = useShowOnce();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const { busy, error, submit } = useSubmit(async () => {
    const { inviteCode } = await request<{ inviteCode: string }>('POST', '/api/users', { email, role });
    showOnce(inviteFor(email, inviteCode));
    void refreshReads();
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">Invite a user</h2>
      <form className="space-y-4" onSubmit={submit}>
        <Field label="Email" type="email" value={email} onValue={setEmail} autoComplete="off" />
        <Labeled label="Role" hint={ROLE_HELP[role]}>
          {(ids) => (
            <select {...ids} className={CONTROL} value={role} onChange={(e) => setRole(e.target.value as Role)}>
              <option value="viewer">Viewer</option>
              <option value="operator">Operator</option>
              <option value="owner">Owner</option>
            </select>
          )}
        </Labeled>
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy}>Create invite</Button>
      </form>
    </Card>
  );
}

function RecoveryKey({ exists }: { exists: boolean }) {
  const showOnce = useShowOnce();
  const heading = useRef<HTMLHeadingElement>(null);
  const [replacing, setReplacing] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    // `replace` is sent only after the warning. Without it, the controller keeps an existing key.
    const { recoveryKey } = await request<{ recoveryKey: string }>('POST', '/api/recovery-key', { replace: replacing });
    showOnce({
      title: 'Store the recovery key',
      text: 'It opens the stored secrets when master.key is lost. Keep it offline, away from the control server.',
      secrets: [recoveryKey],
    });
  });
  const keepOld = () => {
    setReplacing(false);
    heading.current?.focus();
  };
  return (
    <Card>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">Recovery key</h2>
      <p>
        It opens the stored secrets when the file <code>master.key</code> is lost. Keep it offline, away from the
        control server.
      </p>
      {!exists && <Button busy={busy} onClick={() => void submit()}>Create recovery key</Button>}
      {exists && !replacing && <Button secondary onClick={() => setReplacing(true)}>Replace recovery key</Button>}
      {exists && replacing && (
        <div className="space-y-3">
          <FocusNote tone="warn">The old recovery key stops working as soon as you create a new one.</FocusNote>
          <div className="flex flex-wrap gap-3">
            <Button busy={busy} onClick={() => void submit()}>Create new key</Button>
            <Button secondary onClick={keepOld}>Keep the old key</Button>
          </div>
        </div>
      )}
      <ErrorNote>{error}</ErrorNote>
    </Card>
  );
}
