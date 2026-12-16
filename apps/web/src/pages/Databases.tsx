import { useState } from 'react';
import { type DatabaseSummary, request, type Server, type Started } from '../api.ts';
import { useRead, useSubmit, useUser } from '../data.tsx';
import { Link, navigate } from '../router.tsx';
import { Badge, Button, Card, CONTROL, ErrorNote, Field, Labeled, Loading, Note, Page, PRIMARY, type Tone } from '../ui.tsx';

export const databasePath = (name: string): string => `/databases/${encodeURIComponent(name)}`;
export const operationPath = (id: string): string => `/operations/${encodeURIComponent(id)}`;

const STATUS: Record<DatabaseSummary['status'], { label: string; tone: Tone }> = {
  creating: { label: 'Not ready', tone: 'warn' },
  ready: { label: 'Ready', tone: 'good' },
  deleting: { label: 'Deleting', tone: 'warn' },
  deleted: { label: 'Deleted', tone: 'plain' },
};

export function DatabaseBadge({ database: { status, problem } }: { database: DatabaseSummary }) {
  if (status === 'ready' && problem) return <Badge tone="error">Problem</Badge>;
  return <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>;
}

export function Databases() {
  const { role } = useUser();
  const { data, error, isPending } = useRead<{ clusters: DatabaseSummary[] }>('/api/clusters', () => 5_000);
  return (
    <Page title="Databases" action={role !== 'viewer' && <Link to="/create-database" className={PRIMARY}>Create database</Link>}>
      <ErrorNote>{error?.message}</ErrorNote>
      {isPending && <Loading />}
      {data?.clusters.length === 0 && (
        <Card>
          <p className="font-medium">No databases yet</p>
          <p>Add a server first. Then dbpilot installs MongoDB on it, with login, encryption and a closed firewall.</p>
        </Card>
      )}
      {data?.clusters.map((database) => (
        <Card key={database.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold break-all">
              <Link to={databasePath(database.name)} className="text-teal-800 underline dark:text-teal-300">{database.name}</Link>
            </h2>
            <DatabaseBadge database={database} />
          </div>
          <p className="text-sm break-words">{`MongoDB ${database.version} on ${database.server}. One server, not highly available`}</p>
          {database.problem && <p className="text-sm break-words">{database.problem}</p>}
        </Card>
      ))}
    </Page>
  );
}

const isIp = (host: string): boolean => /^\d+\.\d+\.\d+\.\d+$/.test(host);

export function CreateDatabase() {
  const { data, error: readError, isPending } = useRead<{ servers: Server[] }>('/api/servers');
  const free = data?.servers.filter((server) => server.usedBy === null) ?? [];
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState('');
  const [typedAddress, setAddress] = useState<string | null>(null);
  const [publicAddress, setPublicAddress] = useState('');
  const [maxConnections, setMaxConnections] = useState('1000');
  const server = free.find((s) => s.name === chosen) ?? free[0];
  const address = typedAddress ?? (server && isIp(server.host) ? server.host : '');
  const { busy, error, submit } = useSubmit(async () => {
    const { operationId } = await request<Started>('POST', '/api/clusters', {
      name, server: server?.name, address, maxConnections: Number(maxConnections), ...(publicAddress && { publicAddress }),
    });
    navigate(operationPath(operationId));
  });
  return (
    <Page title="Create database">
      <ErrorNote>{readError?.message}</ErrorNote>
      {isPending && <Loading />}
      {data && free.length === 0 && (
        <Note tone="warn">
          There is no free server. Each database needs its own server, and a server whose database was deleted still
          holds the old data. <Link to="/servers" className="font-medium underline">Go to servers</Link>
        </Note>
      )}
      {server && (
        <Card>
          <form className="space-y-4" onSubmit={submit}>
            <Field label="Name" value={name} onValue={setName} maxLength={32} autoComplete="off"
              hint="Small letters, numbers and “-”. It cannot be changed later." />
            <Labeled label="Server">
              {(ids) => (
                <select {...ids} className={CONTROL} value={server.name}
                  onChange={(e) => { setChosen(e.target.value); setAddress(null); }}>
                  {free.map((s) => <option key={s.id} value={s.name}>{`${s.name} (${s.host})`}</option>)}
                </select>
              )}
            </Labeled>
            <Field label="Server's own IPv4 address" value={address} onValue={setAddress}
              hint="An address that “ip addr” shows on the server. On AWS EC2 this is the private address." />
            <Field label="Public IPv4 address, if it is another one" value={publicAddress} onValue={setPublicAddress} required={false}
              hint="On AWS EC2, the Elastic IP. Leave it empty when both are the same." />
            <Field label="Most connections at once" type="number" min={50} max={64000} value={maxConnections} onValue={setMaxConnections}
              hint="1000 fits a server with 4 GB of memory. You can change it later." />
            <Note tone="warn">
              <p className="font-medium">What changes on this server</p>
              <ul className="list-disc space-y-1 pl-5">
                <li>Only this control server can use SSH on it. You can allow more addresses later.</li>
                <li>Nobody can reach the database until you allow an address.</li>
                <li>The SSH user of dbpilot loses full sudo and keeps only the dbpilot helper.</li>
                <li>One server is not highly available. When it stops, the database stops.</li>
              </ul>
            </Note>
            <ErrorNote>{error}</ErrorNote>
            <Button type="submit" busy={busy}>Create database</Button>
          </form>
        </Card>
      )}
    </Page>
  );
}
