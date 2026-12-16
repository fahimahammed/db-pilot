import { useState } from 'react';
import { type CheckResult, request, type Server } from '../api.ts';
import { useRead, useSubmit, useUser } from '../data.tsx';
import { Link } from '../router.tsx';
import { Badge, Button, Card, ErrorNote, Loading, Note, Page, PRIMARY } from '../ui.tsx';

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
        <ServerCard key={server.id} server={server} canCheck={role !== 'viewer'} />
      ))}
    </Page>
  );
}

function ServerCard({ server, canCheck }: { server: Server; canCheck: boolean }) {
  const { name, host, port, username, hostKey, usedBy } = server;
  const [result, setResult] = useState<CheckResult | null>(null);
  const { busy, error, submit } = useSubmit(async () => {
    setResult(null);
    setResult(await request<CheckResult>('POST', `/api/servers/${encodeURIComponent(name)}/check`));
  });
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold break-all">{name}</h2>
        {canCheck && <Button secondary busy={busy} onClick={() => void submit()}>{`Check ${name}`}</Button>}
      </div>
      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
        <dt className="font-medium">Address</dt>
        <dd className="break-all">{host}</dd>
        <dt className="font-medium">SSH</dt>
        <dd className="break-all">{`${username}, port ${port}`}</dd>
        <dt className="font-medium">Database</dt>
        <dd className="break-all">{usedBy ?? 'None, free to use'}</dd>
        <dt className="font-medium">Fingerprint</dt>
        <dd className="font-mono break-all">{hostKey}</dd>
      </dl>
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
