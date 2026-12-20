import { type ReactNode, useState } from 'react';
import { type AccessRule, type Database, type DatabaseUser, type Metrics, request, type Started, type StartedWithPassword } from '../api.ts';
import { refreshReads, useRead, useSubmit, useUser } from '../data.tsx';
import { useShowOnce } from '../one-time.tsx';
import { Link, navigate } from '../router.tsx';
import { Badge, Button, Card, CONTROL, CopyButton, ErrorNote, Field, FocusNote, Labeled, Loading, Note, Page, readable, SECONDARY, time } from '../ui.tsx';
import { bytes, duration } from '../units.ts';
import { BackupCard } from './Backups.tsx';
import { DatabaseBadge, operationPath } from './Databases.tsx';
import { Updates } from './Updates.tsx';
import { levelText, Members, Recover } from './Members.tsx';

const apiPath = (name: string): string => `/api/clusters/${encodeURIComponent(name)}`;

export function DatabasePage({ name }: { name: string }) {
  const { role } = useUser();
  const { data, error, isPending } = useRead<Database>(apiPath(name), (d) => (d?.operationId ? 2_000 : 5_000));
  const ready = data?.status === 'ready';
  const canChange = ready && role !== 'viewer';
  return (
    <Page title={name} action={data && <DatabaseBadge database={data} />}>
      <ErrorNote>{error?.message}</ErrorNote>
      {isPending && <Loading />}
      {data && (
        <>
          <Situation database={data} />
          {ready && <Recover database={data} />}
          {ready && <Members database={data} canChange={canChange} />}
          {ready && <Health metrics={data.metrics} />}
          {ready && <BackupCard database={data} />}
          {ready && <Connect database={data} />}
          {ready && <Users database={data} canChange={canChange} />}
          {ready && <AccessRules database={data} canChange={canChange} />}
          {canChange && <Settings database={data} />}
          {canChange && <Updates database={data} />}
          {canChange && <Import name={name} />}
          {role === 'owner' && <Delete key={String(data.backups?.state)} name={name} canBackUp={data.backups?.state === 'ready'} />}
        </>
      )}
    </Page>
  );
}

function Situation({ database }: { database: Database }) {
  const { operationId, latestOperation, status, problem, servers, version, level } = database;
  const stopped = latestOperation?.status === 'failed' ? latestOperation : null;
  const open = (id: string, text: string) => <Link to={operationPath(id)} className="font-medium underline">{text}</Link>;
  return (
    <div className="space-y-3">
      <p className="-mt-2 font-mono text-xs text-slate-600 dark:text-slate-400">{`MongoDB ${version} · ${servers.join(', ')}`}</p>
      {status !== 'ready' && <p className="text-sm">{levelText({ level, servers })}</p>}
      <div role="status" className="space-y-3 empty:hidden">
        {operationId && <Note tone="plain">A change is not finished yet. Others have to wait. {open(operationId, 'See its steps')}</Note>}
        {stopped && (
          <Note tone="error">
            {status === 'ready' ? `The last change (${readable(stopped.type)}) failed.` : 'This database is not ready, because its last operation failed.'}{' '}
            {open(stopped.id, 'See what happened')}
          </Note>
        )}
        {problem && <Note tone="error">{problem}</Note>}
      </div>
    </div>
  );
}

const percent = (value: number): string => `${Math.round(value)}%`;
const perSecond = (value: number): string => `${bytes(value)}/s`;
const CONNECTION_WARNING = 80;

function Health({ metrics: m }: { metrics: Metrics | null }) {
  if (!m) {
    return <Card><h2 className="text-lg font-medium">Now</h2><p>dbpilot has not measured this database yet. It does this every minute.</p></Card>;
  }
  /** Unknown is never shown as zero. */
  const show = <T,>(value: T | null, text: (value: T) => string): string => (value === null ? 'Unknown' : text(value));
  const used = m.connections !== null && m.connectionLimit ? (m.connections / m.connectionLimit) * 100 : null;
  const values: [string, string][] = [
    ['Role', show(m.role, (r) => (r === 'primary' ? 'Primary, accepts writes' : r === 'secondary' ? 'Secondary' : 'None'))],
    ['Connections', show(m.connections, (n) => (m.connectionLimit === null ? String(n) : `${n} of ${m.connectionLimit}`))],
    ['Processor', show(m.cpuPercent, percent)],
    ['Memory used', show(m.memoryUsedPercent, percent)],
    ['Disk used', show(m.diskUsedPercent, percent)],
    ['Disk free', show(m.diskFreeBytes, bytes)],
    ['Disk read', show(m.diskReadBytesPerSecond, perSecond)],
    ['Disk written', show(m.diskWriteBytesPerSecond, perSecond)],
    ['Network in', show(m.networkInBytesPerSecond, perSecond)],
    ['Network out', show(m.networkOutBytesPerSecond, perSecond)],
    ['Requests', show(m.operationsPerSecond, (n) => `${n < 10 ? n.toFixed(1) : Math.round(n)}/s`)],
    ['Cache used', show(m.cacheUsedPercent, percent)],
    ['Change history kept', show(m.oplogWindowSeconds, duration)],
    ['Running for', show(m.uptimeSeconds, duration)],
  ];
  return (
    <Card>
      <h2 className="text-lg font-medium">Now</h2>
      <p className="text-sm">Of the primary. The list of servers shows the others.</p>
      {used !== null && used >= CONNECTION_WARNING && (
        <Note tone="warn">{`${percent(used)} of the connections are in use. New ones are refused at 100%. Use a smaller maxPoolSize, or allow more connections.`}</Note>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
        {values.map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm text-slate-600 dark:text-slate-400">{label}</dt>
            <dd className="font-medium break-words">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-slate-600 dark:text-slate-400">{`Measured ${time(new Date(m.at).toISOString())}`}</p>
    </Card>
  );
}

function Connect({ database: { name, connectionString, connectionNote } }: { database: Database }) {
  return (
    <Card>
      <h2 className="text-lg font-medium">Connect</h2>
      <p>Applications need three things: this address, a database user, and the CA file of this database.</p>
      <div className="rounded-lg bg-slate-950 px-5 py-4 text-slate-100 ring-1 ring-black/5 dark:bg-[#0f0f10] dark:ring-white/8">
        <p className="font-mono text-xs text-slate-400">Address</p>
        <p data-testid="connection-string" className="mt-2 font-mono text-sm leading-6 break-all">{connectionString}</p>
      </div>
      {connectionNote && <Note tone="warn">{connectionNote}</Note>}
      <div className="flex flex-wrap items-start gap-3">
        <CopyButton text={connectionString} />
        <a href={`${apiPath(name)}/ca.pem`} download className={SECONDARY}>Download CA file</a>
      </div>
      <p className="text-sm">Give the file to the driver with the option <code>tlsCAFile</code>. Never turn certificate checks off.</p>
    </Card>
  );
}

/** A button that asks again before it does something that cannot be undone. */
function Confirmed({ label, about, warning, act }: { label: string; about: string; warning: string; act(): Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    await act();
    setAsking(false);
  });
  const name = <>{label}<span className="sr-only"> {about}</span></>;
  return (
    <div className="space-y-2">
      {asking ? (
        <>
          <FocusNote tone="warn">{warning}</FocusNote>
          <div className="flex flex-wrap gap-2">
            <Button busy={busy} onClick={() => void submit()}>{name}</Button>
            <Button secondary onClick={() => setAsking(false)}>Keep<span className="sr-only"> {about}</span></Button>
          </div>
        </>
      ) : <Button secondary onClick={() => setAsking(true)}>{name}</Button>}
      <ErrorNote>{error}</ErrorNote>
    </div>
  );
}

const STATE_LABEL = { saving: 'Not active yet', ready: 'Active', deleting: 'Being removed' } as const;
const ItemBadge = ({ state }: { state: keyof typeof STATE_LABEL }) =>
  <Badge tone={state === 'ready' ? 'good' : 'warn'}>{STATE_LABEL[state]}</Badge>;

const Item = ({ title, detail, state, children }: {
  title: string; detail: string; state: keyof typeof STATE_LABEL; children?: ReactNode;
}) => (
  <li className="space-y-2 border-t border-slate-200 pt-3 dark:border-slate-700">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="font-medium break-all">{title}</span>
      <ItemBadge state={state} />
    </div>
    <p className="text-sm break-words">{detail}</p>
    {children}
  </li>
);

function Users({ database: { name, users }, canChange }: { database: Database; canChange: boolean }) {
  return (
    <Card>
      <h2 className="text-lg font-medium">Database users</h2>
      {users.length === 0 && <p>No users yet. Each application should have its own.</p>}
      {users.length > 0 && (
        <ul className="space-y-3">
          {users.map((user) => <UserItem key={user.username} name={name} user={user} canChange={canChange} />)}
        </ul>
      )}
      {canChange && <AddUser name={name} />}
    </Card>
  );
}

/** Shows a new password once. The operation goes on meanwhile. */
function useShowPassword() {
  const showOnce = useShowOnce();
  return ({ connectionString }: StartedWithPassword, username: string) => {
    showOnce({
      title: `Store the password of ${username}`,
      text: 'This is the complete address with the password. It works as soon as the change is finished, after a few seconds.',
      secrets: [connectionString],
    });
    void refreshReads();
  };
}

function UserItem({ name, user: { username, database, role, state }, canChange }: { name: string; user: DatabaseUser; canChange: boolean }) {
  const showPassword = useShowPassword();
  const path = `${apiPath(name)}/users/${encodeURIComponent(username)}`;
  return (
    <Item title={username} state={state} detail={`${role === 'read' ? 'Can read' : 'Can read and write'} ${database}`}>
      {canChange && (
        <div className="flex flex-wrap gap-3">
          <Confirmed label="New password" about={`for ${username}`}
            warning={`The old password of ${username} stops working. Applications that use it cannot connect again until they have the new one.`}
            act={async () => showPassword(await request<StartedWithPassword>('POST', `${path}/password`, {}), username)} />
          <Confirmed label="Delete" about={username} warning={`Applications that use ${username} lose access. The data stays.`}
            act={async () => {
              await request('DELETE', path);
              await refreshReads();
            }} />
        </div>
      )}
    </Item>
  );
}

function AddUser({ name }: { name: string }) {
  const showPassword = useShowPassword();
  const [username, setUsername] = useState('');
  const [database, setDatabase] = useState('');
  const [role, setRole] = useState('readWrite');
  const [instances, setInstances] = useState('1');
  const { busy, error, submit } = useSubmit(async () => {
    const answer = await request<StartedWithPassword>('POST', `${apiPath(name)}/users`, {
      username, database, role, instances: Number(instances),
    });
    showPassword(answer, username);
  });
  return (
    <form className="space-y-4 border-t border-slate-200 pt-4 dark:border-slate-700" onSubmit={submit}>
      <h3 className="font-medium">Add a user</h3>
      <Field label="User name" value={username} onValue={setUsername} maxLength={32} autoComplete="off" />
      <Field label="Database of the user" value={database} onValue={setDatabase} maxLength={63} autoComplete="off"
        hint="MongoDB creates it with the first write." />
      <Labeled label="May">
        {(ids) => (
          <select {...ids} className={CONTROL} value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="readWrite">Read and write</option>
            <option value="read">Only read</option>
          </select>
        )}
      </Labeled>
      <Field label="Copies of the application" type="number" min={1} max={1000} value={instances} onValue={setInstances}
        hint="How many run at once. dbpilot suggests a connection pool that fits all of them." />
      <ErrorNote>{error}</ErrorNote>
      <Button type="submit" busy={busy}>Add user</Button>
    </form>
  );
}

const ruleDetail = ({ purpose, note, value, resolved }: AccessRule): string =>
  [
    purpose === 'ssh' ? 'SSH to the server' : 'Database',
    resolved.join() === value ? '' : `now ${resolved.join(', ')}`,
    note,
  ].filter(Boolean).join(' · ');

function AccessRules({ database: { name, rules }, canChange }: { database: Database; canChange: boolean }) {
  return (
    <Card>
      <h2 className="text-lg font-medium">Who can connect</h2>
      <p>The firewall refuses everyone who is not listed here. This control server can always use SSH.</p>
      {rules.length === 0 && <p>No address is allowed yet, so no application can connect.</p>}
      {rules.length > 0 && (
        <ul className="space-y-3">
          {rules.map((rule) => (
            <Item key={rule.id} title={rule.value} state={rule.state} detail={ruleDetail(rule)}>
              {canChange && (
                <Confirmed label="Remove" about={rule.value} warning={`New connections from ${rule.value} are refused.`}
                  act={async () => {
                    await request('DELETE', `${apiPath(name)}/access/${encodeURIComponent(rule.id)}`);
                    await refreshReads();
                  }} />
              )}
            </Item>
          ))}
        </ul>
      )}
      {canChange && <AllowAddress name={name} />}
    </Card>
  );
}

const isEveryone = (value: string): boolean => /\/[0-7]$/.test(value.trim());

function AllowAddress({ name }: { name: string }) {
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  const [purpose, setPurpose] = useState('database');
  const [confirm, setConfirm] = useState('');
  const everyone = isEveryone(value);
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', `${apiPath(name)}/access`, { value, note, purpose, ...(everyone && { confirm }) });
    setValue('');
    setNote('');
    setConfirm('');
    await refreshReads();
  });
  return (
    <form className="space-y-4 border-t border-slate-200 pt-4 dark:border-slate-700" onSubmit={submit}>
      <h3 className="font-medium">Allow an address</h3>
      <Field label="IPv4 address, network or domain" value={value} onValue={setValue} autoComplete="off"
        hint="For example 203.0.113.7, 10.0.0.0/24 or app.example.com. dbpilot looks up a domain again every 5 minutes." />
      {everyone && (
        <>
          <Note tone="warn">Nearly everyone on the internet can then try to log in. Only passwords protect the data.</Note>
          <Field label="Type the network again to confirm" value={confirm} onValue={setConfirm} autoComplete="off" />
        </>
      )}
      <Labeled label="For">
        {(ids) => (
          <select {...ids} className={CONTROL} value={purpose} onChange={(e) => setPurpose(e.target.value)}>
            <option value="database">The database</option>
            <option value="ssh">SSH to the server</option>
          </select>
        )}
      </Labeled>
      <Field label="Note" value={note} onValue={setNote} required={false} maxLength={100} autoComplete="off" />
      <ErrorNote>{error}</ErrorNote>
      <Button type="submit" busy={busy}>Allow</Button>
    </form>
  );
}

/** Starts an operation and shows its steps. */
function useOperation(path: string, body: () => object | undefined = () => undefined) {
  return useSubmit(async () => {
    const { operationId } = await request<Started>('POST', path, body());
    navigate(operationPath(operationId));
  });
}

function Action({ title, text, label, path }: { title: string; text: string; label: string; path: string }) {
  const { busy, error, submit } = useOperation(path);
  return (
    <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-700">
      <h3 className="font-medium">{title}</h3>
      <p className="text-sm">{text}</p>
      <ErrorNote>{error}</ErrorNote>
      <Button secondary busy={busy} onClick={() => void submit()}>{label}</Button>
    </div>
  );
}

function Settings({ database }: { database: Database }) {
  const { name, maxConnections, certificateExpiresAt, zone } = database;
  const [connections, setConnections] = useState(String(maxConnections));
  const { busy, error, submit } = useOperation(`${apiPath(name)}/connections`, () => ({ maxConnections: Number(connections) }));
  return (
    <Card>
      <h2 className="text-lg font-medium">Settings</h2>
      <form className="space-y-3" onSubmit={submit}>
        <Field label="Most connections at once" type="number" min={50} max={64000} value={connections} onValue={setConnections}
          hint="MongoDB restarts to use a new number, one server after the other. With one server, the database is away for some seconds." />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" secondary busy={busy}>Change connections</Button>
      </form>
      <Names name={name} zone={zone} />
      <Action title="Certificate" label="Renew now" path={`${apiPath(name)}/certificate`}
        text={`Valid until ${time(certificateExpiresAt)}. dbpilot renews it 30 days earlier, without a restart.`} />
      <Action title="Firewall test" label="Test the firewall" path={`${apiPath(name)}/firewall-test`}
        text="Locks dbpilot and every application out for about a minute, and proves that the server undoes this alone. Do this before real use, not during it." />
    </Card>
  );
}

function Names({ name, zone }: { name: string; zone: string | null }) {
  const { role } = useUser();
  const { data } = useRead<{ zone: string | null }>('/api/dns');
  if (zone) {
    return (
      <Action title="DNS name" label="Publish again" path={`${apiPath(name)}/dns`}
        text={`The database has the name ${name}.db.${zone}. Publish again after a change in Cloudflare.`} />
    );
  }
  if (data?.zone) {
    return (
      <Action title="DNS name" label="Use a DNS name" path={`${apiPath(name)}/dns`}
        text={`Applications can then use ${name}.db.${data.zone} in place of an IP address. The IP address keeps working, but the connection string changes.`} />
    );
  }
  return (
    <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-700">
      <h3 className="font-medium">DNS name</h3>
      <p className="text-sm">
        Applications can use a name in place of an IP address when dbpilot can change a Cloudflare zone.{' '}
        {role === 'owner' ? <Link to="/dns" className="font-medium underline">Set up Cloudflare</Link> : 'An owner can set this up.'}
      </p>
    </div>
  );
}

function Import({ name }: { name: string }) {
  const { data, error: readError } = useRead<{ folder: string; files: { name: string; bytes: number }[] }>('/api/imports');
  const [chosen, setChosen] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const file = chosen || (data?.files[0]?.name ?? '');
  const { busy, error, submit } = useOperation(`${apiPath(name)}/imports`, () => ({ file, from, to }));
  return (
    <Card>
      <h2 className="text-lg font-medium">Import a dump</h2>
      <ErrorNote>{readError?.message}</ErrorNote>
      {data?.files.length === 0 && (
        <p className="break-words">
          Make a file with <code>mongodump --archive --gzip</code> and copy it to <code className="break-all">{data.folder}</code> on
          the control server. Then open this page again.
        </p>
      )}
      {data && data.files.length > 0 && (
        <form className="space-y-4" onSubmit={submit}>
          <Labeled label="File">
            {(ids) => (
              <select {...ids} className={CONTROL} value={file} onChange={(e) => setChosen(e.target.value)}>
                {data.files.map((f) => <option key={f.name} value={f.name}>{`${f.name} (${bytes(f.bytes)})`}</option>)}
              </select>
            )}
          </Labeled>
          <Field label="Database in the file" value={from} onValue={setFrom} maxLength={63} autoComplete="off" />
          <Field label="New database" value={to} onValue={setTo} maxLength={63} autoComplete="off"
            hint="It must be empty. Existing data is never replaced." />
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" secondary busy={busy}>Import</Button>
        </form>
      )}
    </Card>
  );
}

function Delete({ name, canBackUp }: { name: string; canBackUp: boolean }) {
  const [wantsBackup, setBackup] = useState(canBackUp);
  const [confirm, setConfirm] = useState('');
  const [serverIsGone, setGone] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    const { operationId } = await request<Started>('DELETE', apiPath(name), {
      confirm, serverIsGone, lastBackup: wantsBackup && !serverIsGone,
    });
    navigate(operationPath(operationId));
  });
  return (
    <Card>
      <h2 className="text-lg font-medium">Delete database</h2>
      <p>
        MongoDB stops and nobody can connect any more. {canBackUp ? 'Its backups stay in the storage and can still be restored.' : 'It has no backups.'}{' '}
        The data files stay on the server, so you can still copy them. To use the server for another database, reset it
        under Servers. That removes the old data.
      </p>
      <form className="space-y-4" onSubmit={submit}>
        <Field label={`Type ${name} to confirm`} value={confirm} onValue={setConfirm} autoComplete="off" />
        {canBackUp && !serverIsGone && (
          <label className="flex min-h-6 items-center gap-2 text-sm">
            <input type="checkbox" className="size-5 shrink-0" checked={wantsBackup} onChange={(e) => setBackup(e.target.checked)} />
            Make a last backup first, and keep it
          </label>
        )}
        <label className="flex min-h-6 items-center gap-2 text-sm">
          <input type="checkbox" className="size-5 shrink-0" checked={serverIsGone} onChange={(e) => setGone(e.target.checked)} />
          The server does not exist any more. Only forget the database
        </label>
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy}>Delete database</Button>
      </form>
    </Card>
  );
}
