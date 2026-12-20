import { useState } from 'react';
import { ApiError, type DatabaseSummary, request, type Server, type Started } from '../api.ts';
import { useRead, useSubmit, useUser } from '../data.tsx';
import { Link, navigate } from '../router.tsx';
import { EMPTY_PLACE, levelText, PlaceFields, placeBody } from './Members.tsx';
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
      {data && data.clusters.length > 0 && (
        <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white dark:divide-white/8 dark:border-white/8 dark:bg-slate-900">
          {data.clusters.map((database) => (
            <li key={database.id} className="space-y-1 px-6 py-5">
              <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
                <h2 className="text-lg font-medium break-all">
                  <Link to={databasePath(database.name)} className="underline-offset-4 hover:underline">{database.name}</Link>
                </h2>
                <DatabaseBadge database={database} />
              </div>
              <p className="font-mono text-xs text-slate-600 dark:text-slate-400">{`MongoDB ${database.version} · ${database.servers.join(', ')}`}</p>
              <p className="text-sm break-words text-slate-600 dark:text-slate-400">{levelText(database)}</p>
              {database.problem && <p className="text-sm break-words text-red-800 dark:text-red-300">{database.problem}</p>}
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}

const isIp = (host: string): boolean => /^\d+\.\d+\.\d+\.\d+$/.test(host);

/** The choices for a new database, also for one that is made by a restore. */
export function useNewDatabase() {
  const { data, error, isPending } = useRead<{ servers: Server[] }>('/api/servers');
  const free = data?.servers.filter((server) => server.usedBy === null) ?? [];
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState('');
  const [typedAddress, setAddress] = useState<string | null>(null);
  const [publicAddress, setPublicAddress] = useState('');
  const [maxConnections, setMaxConnections] = useState('1000');
  const server = free.find((s) => s.name === chosen) ?? free[0];
  const address = typedAddress ?? (server && isIp(server.host) ? server.host : '');
  const choose = (serverName: string) => {
    setChosen(serverName);
    setAddress(null);
  };
  return {
    readError: error?.message, isPending, free, server, noServer: data !== undefined && free.length === 0,
    name, setName, choose, address, setAddress, publicAddress, setPublicAddress, maxConnections, setMaxConnections,
    body: () => ({ name, server: server?.name, address, maxConnections: Number(maxConnections), ...(publicAddress && { publicAddress }) }),
  };
}

export const NoFreeServer = () => (
  <Note tone="warn">
    There is no free server. Each database needs its own server, and a server whose database was deleted still
    holds the old data until you reset it. <Link to="/servers" className="font-medium underline">Go to servers</Link>
  </Note>
);

export function NewDatabaseFields({ form }: { form: ReturnType<typeof useNewDatabase> & { isHighlyAvailable?: boolean } }) {
  return (
    <>
      <Field label="Name" value={form.name} onValue={form.setName} maxLength={32} autoComplete="off"
        hint="Small letters, numbers and “-”. It cannot be changed later." />
      <Labeled label="Server">
        {(ids) => (
          <select {...ids} className={CONTROL} value={form.server?.name} onChange={(e) => form.choose(e.target.value)}>
            {form.free.map((s) => <option key={s.id} value={s.name}>{`${s.name} (${s.host})`}</option>)}
          </select>
        )}
      </Labeled>
      <Field label="Server's own IPv4 address" value={form.address} onValue={form.setAddress}
        hint="An address that “ip addr” shows on the server. On AWS EC2 this is the private address." />
      <Field label="Public IPv4 address, if it is another one" value={form.publicAddress} onValue={form.setPublicAddress} required={false}
        hint="On AWS EC2, the Elastic IP. Leave it empty when both are the same." />
      <Field label="Most connections at once" type="number" min={50} max={64000} value={form.maxConnections} onValue={form.setMaxConnections}
        hint="1000 fits a server with 4 GB of memory. You can change it later." />
      <Note tone="warn">
        <p className="font-medium">What changes on this server</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Only this control server can use SSH on it. You can allow more addresses later.</li>
          <li>Nobody can reach the database until you allow an address.</li>
          <li>The SSH user of dbpilot loses full sudo and keeps only the dbpilot helper.</li>
          {!form.isHighlyAvailable && <li>One server is not highly available. When it stops, the database stops.</li>}
        </ul>
      </Note>
    </>
  );
}

export function CreateDatabase() {
  const form = useNewDatabase();
  const [three, setThree] = useState(false);
  const [others, setOthers] = useState([EMPTY_PLACE, EMPTY_PLACE]);
  const [warning, setWarning] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    try {
      const { operationId } = await request<Started>('POST', '/api/clusters', {
        ...form.body(), ...(three && { others: others.map(placeBody), acceptPlacement: accepted }),
      });
      navigate(operationPath(operationId));
    } catch (failure) {
      if (!(failure instanceof ApiError && failure.code === 'not_confirmed')) throw failure;
      setWarning(failure.message);
    }
  });
  const rest = form.free.filter((s) => s.name !== form.server?.name);
  return (
    <Page title="Create database">
      <ErrorNote>{form.readError}</ErrorNote>
      {form.isPending && <Loading />}
      {form.noServer && <NoFreeServer />}
      {form.server && (
        <Card>
          <form className="space-y-4" onSubmit={submit}>
            <NewDatabaseFields form={{ ...form, isHighlyAvailable: three }} />
            <label className="flex min-h-6 items-center gap-2 text-sm">
              <input type="checkbox" className="size-5 shrink-0" checked={three} onChange={(e) => setThree(e.target.checked)} />
              Three servers, highly available
            </label>
            {three && rest.length < 2 && <Note tone="warn">Three servers need two more free servers. You can also add them later.</Note>}
            {three && others.map((place, i) => (
              <PlaceFields key={i} label={`Server ${i + 2}`} free={rest.filter((s) => s.name === place.server || !others.some((p) => p.server === s.name))}
                place={place} onPlace={(next) => setOthers(others.map((p, j) => (j === i ? next : p)))} />
            ))}
            {warning && (
              <div className="space-y-2">
                <Note tone="warn">{warning}</Note>
                <label className="flex min-h-6 items-center gap-2 text-sm">
                  <input type="checkbox" className="size-5 shrink-0" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
                  I accept this. One problem there can stop more than one server
                </label>
              </div>
            )}
            <ErrorNote>{error}</ErrorNote>
            <Button type="submit" busy={busy}>Create database</Button>
          </form>
        </Card>
      )}
    </Page>
  );
}
