import type { Role } from '@dbpilot/core';
import { useState } from 'react';
import { request, type User } from '../api.ts';
import { refreshReads, refreshState, useRead, useSubmit } from '../data.tsx';
import { Badge, Button, Card, CONTROL, CopyButton, ErrorNote, Field, KeepSafe, Labeled, Loading, Note, Page } from '../ui.tsx';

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
                  <td><Badge tone={user.ready ? 'good' : 'plain'}>{user.ready ? 'Active' : 'Invited'}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <InviteUser />
      <RecoveryKey exists={hasRecoveryKey} />
    </Page>
  );
}

function InviteUser() {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [invite, setInvite] = useState<{ email: string; code: string } | null>(null);
  const { busy, error, submit } = useSubmit(async () => {
    const { inviteCode } = await request<{ inviteCode: string }>('POST', '/api/users', { email, role });
    setInvite({ email, code: inviteCode });
    setEmail('');
    await refreshReads();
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
      {invite && (
        <div role="status" className="space-y-3">
          <p>
            Send this code to <strong className="break-all">{invite.email}</strong>. It is shown only now and works
            once, within 7 days. They open this console and choose “I have an invite code”.
          </p>
          <p data-testid="secret-to-store" className="rounded-lg bg-slate-100 p-4 font-mono text-sm break-all dark:bg-slate-800">{invite.code}</p>
          <CopyButton text={invite.code} />
        </div>
      )}
    </Card>
  );
}

function RecoveryKey({ exists }: { exists: boolean }) {
  const [key, setKey] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    const { recoveryKey } = await request<{ recoveryKey: string }>('POST', '/api/recovery-key');
    setKey(recoveryKey);
    setReplacing(false);
    await refreshState();
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">Recovery key</h2>
      <p>
        It opens the stored secrets when the file <code>master.key</code> is lost. Keep it offline, away from the
        control server.
      </p>
      {key !== null && <KeepSafe secrets={[key]} onStored={() => setKey(null)} />}
      {key === null && !exists && <Button busy={busy} onClick={() => void submit()}>Create recovery key</Button>}
      {key === null && exists && !replacing && (
        <Button secondary onClick={() => setReplacing(true)}>Replace recovery key</Button>
      )}
      {key === null && replacing && (
        <div className="space-y-3">
          <Note tone="warn">The old recovery key stops working as soon as you create a new one.</Note>
          <div className="flex flex-wrap gap-3">
            <Button busy={busy} onClick={() => void submit()}>Create new key</Button>
            <Button secondary onClick={() => setReplacing(false)}>Keep the old key</Button>
          </div>
        </div>
      )}
      <ErrorNote>{error}</ErrorNote>
    </Card>
  );
}
