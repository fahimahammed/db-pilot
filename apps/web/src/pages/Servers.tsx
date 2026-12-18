import { useState } from 'react';
import { type CheckResult, request, type Server } from '../api.ts';
import { refreshReads, useRead, useSubmit, useUser } from '../data.tsx';
import { Link } from '../router.tsx';
import { Badge, Button, Card, ErrorNote, Field, Loading, Note, Page, PRIMARY } from '../ui.tsx';

export function Servers() {
  const { role } = useUser();
  const { data, error, isPending } = useRead<{ servers: Server[] }>('/api/servers');
  const add = role === 'owner' && <Link to="/servers/add" className={PRIMARY}>Add server</Link>;
  return (
    <Page title="Servers" action={add}>
      <ErrorNote>{error?.message}</ErrorNote>
      {isPending && <Loading />}
      {data?.servers.length === 0 && (
        <Card>
          <p className="font-medium">No servers yet</p>
          <p>Add an Ubuntu 24.04 server that dbpilot can reach over SSH. Adding it changes nothing on the server.</p>
        </Card>
      )}
      {data?.servers.map((server) => (
        <ServerCard key={server.id} server={server} canCheck={role !== 'viewer'} canEdit={role === 'owner'} />
      ))}
    </Page>
  );
}

function ServerCard({ server, canCheck, canEdit }: { server: Server; canCheck: boolean; canEdit: boolean }) {
  const { name, host, port, username, hostKey, usedBy, location } = server;
  const [result, setResult] = useState<CheckResult | null>(null);
  const { busy, error, submit } = useSubmit(async () => {
    setResult(null);
    setResult(await request<CheckResult>('POST', `/api/servers/${encodeURIComponent(name)}/check`));
  });
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-medium break-all">{name}</h2>
        {canCheck && <Button secondary busy={busy} onClick={() => void submit()}>{`Check ${name}`}</Button>}
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
        <dt className="text-slate-600 dark:text-slate-400">Address</dt>
        <dd className="break-all">{host}</dd>
        <dt className="text-slate-600 dark:text-slate-400">SSH</dt>
        <dd className="break-all">{`${username}, port ${port}`}</dd>
        <dt className="text-slate-600 dark:text-slate-400">Place</dt>
        <dd className="break-all">{location || 'Not given'}</dd>
        <dt className="text-slate-600 dark:text-slate-400">Database</dt>
        <dd className="break-all">{usedBy ?? 'None, free to use'}</dd>
        <dt className="text-slate-600 dark:text-slate-400">Fingerprint</dt>
        <dd className="font-mono break-all">{hostKey}</dd>
      </dl>
      {canEdit && <Place name={name} location={location} />}
      <ErrorNote>{error}</ErrorNote>
      <div role="status" className="space-y-3">
        {busy && <p className="text-sm">Checking {name}. This only reads from the server…</p>}
        {result && (
          <Note tone={result.ready ? 'good' : 'error'}>
            {result.ready
              ? `${name} is ready${result.findings.length > 0 ? ', with something to know' : ''}`
              : `${name} is not suitable yet`}
          </Note>
        )}
        {result && result.findings.length > 0 && (
          <ul className="space-y-2 text-sm">
            {result.findings.map(({ code, level, message }) => (
              <li key={code} className="flex flex-wrap items-baseline gap-2">
                <Badge tone={level === 'block' ? 'error' : 'warn'}>{level === 'block' ? 'Must fix' : 'Warning'}</Badge>
                <span className="min-w-0 break-words">{message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

function Place({ name, location }: { name: string; location: string }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(location);
  const { busy, error, submit } = useSubmit(async () => {
    await request('PATCH', `/api/servers/${encodeURIComponent(name)}`, { location: value });
    await refreshReads();
    setEditing(false);
  });
  if (!editing) return <Button secondary onClick={() => setEditing(true)}>Change place<span className="sr-only"> of {name}</span></Button>;
  return (
    <form className="space-y-3" onSubmit={submit}>
      <Field label={`Place of ${name}`} value={value} onValue={setValue} required={false} maxLength={60} autoComplete="off"
        hint="Such as the provider and its zone. Two servers of one database should not share it." />
      <ErrorNote>{error}</ErrorNote>
      <Button type="submit" busy={busy}>Save place</Button>
    </form>
  );
}
