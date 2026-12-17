import { useState } from 'react';
import { type Database, type DatabaseSummary, request } from '../api.ts';
import { useRead, useSubmit, useUser } from '../data.tsx';
import { Link } from '../router.tsx';
import { Button, Card, CONTROL, ErrorNote, Field, Labeled, Loading, Note, Page } from '../ui.tsx';

interface Found {
  lines: string[];
  truncated: boolean;
}
interface EventFound {
  operationId: string;
  type: string;
  cluster: string | null;
  at: number;
  message: string;
}
const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

export function Logs() {
  const { role } = useUser();
  return (
    <Page title="Logs">
      {role !== 'viewer' && <ServerLogs />}
      <OperationHistory />
    </Page>
  );
}

function ServerLogs() {
  const { data, error, isPending } = useRead<{ clusters: DatabaseSummary[] }>('/api/clusters');
  const ready = data?.clusters.filter((c) => c.status === 'ready') ?? [];
  const [chosen, setChosen] = useState('');
  const name = chosen || (ready[0]?.name ?? '');
  const detail = useRead<Database>(`/api/clusters/${encodeURIComponent(name)}`, () => false, { enabled: name !== '' });
  const [member, setMember] = useState('');
  const [service, setService] = useState('mongod');
  const [contains, setContains] = useState('');
  const [minutes, setMinutes] = useState('60');
  const [found, setFound] = useState<Found | null>(null);
  const members = detail.data?.members ?? [];
  const server = member || (members[0]?.name ?? '');
  const search = useSubmit(async () => {
    setFound(null);
    const query = new URLSearchParams({ member: server, service, contains, minutes, lines: '500' });
    setFound(await request<Found>('GET', `/api/clusters/${encodeURIComponent(name)}/logs?${query.toString()}`));
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">Server logs</h2>
      <p>dbpilot reads them from the server when you ask, and keeps no copy. A server that is gone has no logs to show.</p>
      <ErrorNote>{error?.message}</ErrorNote>
      {isPending && <Loading />}
      {data && ready.length === 0 && <p>No database is ready.</p>}
      {ready.length > 0 && (
        <form className="space-y-4" onSubmit={search.submit}>
          <Labeled label="Database">
            {(ids) => (
              <select {...ids} className={CONTROL} value={name} onChange={(e) => { setChosen(e.target.value); setMember(''); }}>
                {ready.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
              </select>
            )}
          </Labeled>
          <Labeled label="Server">
            {(ids) => (
              <select {...ids} className={CONTROL} value={server} onChange={(e) => setMember(e.target.value)}>
                {members.map((m) => <option key={m.name} value={m.name}>{`${m.name} on ${m.server}`}</option>)}
              </select>
            )}
          </Labeled>
          <Labeled label="Program">
            {(ids) => (
              <select {...ids} className={CONTROL} value={service} onChange={(e) => setService(e.target.value)}>
                <option value="mongod">MongoDB</option>
                <option value="pbm-agent">Backup agent</option>
              </select>
            )}
          </Labeled>
          <Field label="Contains" value={contains} onValue={setContains} required={false} maxLength={100} autoComplete="off"
            hint="Plain text, any case. Leave it empty for every line." />
          <Field label="Minutes back" type="number" min={1} max={10080} value={minutes} onValue={setMinutes} />
          <ErrorNote>{search.error}</ErrorNote>
          <Button type="submit" busy={search.busy}>Search</Button>
        </form>
      )}
      <div role="status">
        {found && <p className="text-sm">{found.lines.length === 0 ? 'No line matches.' : `${found.lines.length} lines${found.truncated ? ', the newest ones. Search with more words to see older ones.' : '.'}`}</p>}
      </div>
      {found && found.lines.length > 0 && (
        <pre data-testid="log-lines" tabIndex={0} className="max-h-[32rem] overflow-auto rounded-lg bg-slate-100 p-3 text-xs dark:bg-slate-800">{found.lines.join('\n')}</pre>
      )}
    </Card>
  );
}

function OperationHistory() {
  const [contains, setContains] = useState('');
  const [found, setFound] = useState<EventFound[] | null>(null);
  const search = useSubmit(async () => {
    setFound((await request<{ events: EventFound[] }>('GET', `/api/events?${new URLSearchParams({ contains }).toString()}`)).events);
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">Operation history</h2>
      <p>Every step of every operation, with its error. Kept on the control server.</p>
      <form className="space-y-4" onSubmit={search.submit}>
        <Field label="Search operations" value={contains} onValue={setContains} required={false} maxLength={100} autoComplete="off"
          hint="Such as a step, a server or an error." />
        <ErrorNote>{search.error}</ErrorNote>
        <Button type="submit" secondary busy={search.busy}>Search operations</Button>
      </form>
      {found && found.length === 0 && <Note tone="plain">Nothing found.</Note>}
      {found && found.length > 0 && (
        <ul className="space-y-1 text-sm">
          {found.map((e) => (
            <li key={`${e.operationId}-${e.at}-${e.message}`} className="break-words">
              {`${utc(e.at)} `}
              <Link to={`/operations/${encodeURIComponent(e.operationId)}`} className="underline">{`${e.type}${e.cluster ? ` of ${e.cluster}` : ''}`}</Link>
              {`: ${e.message}`}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
