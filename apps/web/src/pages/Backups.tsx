import { useState } from 'react';
import { type BackupDetail, type BackupSummary, type ControllerBackup, type Database, type Range, request, type Started } from '../api.ts';
import { refreshReads, useRead, useSubmit, useUser } from '../data.tsx';
import { Link, navigate } from '../router.tsx';
import { Badge, Button, Card, CONTROL, ErrorNote, Field, Labeled, Loading, Note, Page, PRIMARY, SECONDARY, time } from '../ui.tsx';
import { bytes, duration } from '../units.ts';
import { databasePath, NewDatabaseFields, NoFreeServer, operationPath, useNewDatabase } from './Databases.tsx';

export const backupPath = (id: string): string => `/backups/${encodeURIComponent(id)}`;
export const setupPath = (name: string): string => `/set-up-backups/${encodeURIComponent(name)}`;
const clusterPath = (name: string): string => `/api/clusters/${encodeURIComponent(name)}/backups`;

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 19);
/** Restore times are always in UTC, so every time on these pages is too. */
export const utc = (seconds: number): string => `${iso(seconds).replace('T', ' ')} UTC`;
const clock = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** Sends a change that becomes an operation, and shows its steps. */
const useOperation = (method: 'POST' | 'PATCH', path: string, body: () => object) =>
  useSubmit(async () => {
    const { operationId } = await request<Started>(method, path, body());
    navigate(operationPath(operationId));
  });

export function Backups() {
  const { role } = useUser();
  const { data, error, isPending } = useRead<{ databases: BackupSummary[] }>('/api/backups', () => 10_000);
  return (
    <Page title="Backups">
      <ErrorNote>{error?.message}</ErrorNote>
      {isPending && <Loading />}
      {data?.databases.length === 0 && (
        <Card>
          <p className="font-medium">No database has backups yet</p>
          <p>Open a database to set them up. Until then, its data is lost when its server is lost.</p>
          <p><Link to="/databases" className={SECONDARY}>Go to databases</Link></p>
        </Card>
      )}
      {data?.databases.map((database) => (
        <Card key={database.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold break-all">
              <Link to={backupPath(database.id)} className="text-teal-800 underline dark:text-teal-300">{database.name}</Link>
            </h2>
            <SummaryBadge summary={database} />
          </div>
          <p className="text-sm">{database.to === null ? 'Nothing is known to be restorable.' : `Can be restored up to ${utc(database.to)}`}</p>
          <p className="text-sm">{proof(database.lastProof)}</p>
          {database.problem && <p className="text-sm break-words">{database.problem}</p>}
        </Card>
      ))}
      {role === 'owner' && <Controller />}
    </Page>
  );
}

function SummaryBadge({ summary: { isDeleted, state, problem } }: { summary: BackupSummary }) {
  if (isDeleted) return <Badge tone="plain">Deleted</Badge>;
  if (state === 'saving') return <Badge tone="warn">Not active yet</Badge>;
  return problem ? <Badge tone="error">Problem</Badge> : <Badge tone="good">Active</Badge>;
}
const proof = (at: number | null): string =>
  at === null ? 'No restore was proven yet. A backup counts only after a restore.' : `Last proven restore: ${utc(at / 1000)}`;

export function BackupPage({ id }: { id: string }) {
  const { role } = useUser();
  const { data, error, isPending } = useRead<BackupDetail>(`/api/backups/${encodeURIComponent(id)}`, () => 15_000);
  const isActive = data !== undefined && !data.isDeleted && data.state === 'ready';
  return (
    <Page title={data ? `Backups of ${data.name}` : 'Backups'} action={data && <SummaryBadge summary={data} />}>
      <ErrorNote>{error?.message}</ErrorNote>
      {isPending && <Loading />}
      {data && (
        <>
          <div role="status" className="space-y-3 empty:hidden">
            {data.state === 'saving' && <Note tone="warn">The storage is saved, but its setup has not finished. See the operations of this database.</Note>}
            {data.problems.map((problem) => <Note key={problem} tone="error">{problem}</Note>)}
          </div>
          <Window data={data} />
          {isActive && role !== 'viewer' && <BackUpNow name={data.name} />}
          <BackupList data={data} canKeep={isActive && role === 'owner'} />
          {role !== 'viewer' && <Restore data={data} />}
          <Restores data={data} />
          {!data.isDeleted && role === 'owner' && <Settings data={data} />}
        </>
      )}
    </Page>
  );
}

const RangeList = ({ ranges }: { ranges: Range[] }) => (
  <ul className="list-disc space-y-1 pl-5">
    {ranges.map(({ from, to }) => <li key={from}>{`${utc(from)} to ${utc(to)}`}</li>)}
  </ul>
);

function Window({ data: { ranges, gaps, at, lastProof, isProtected, retentionDays } }: { data: BackupDetail }) {
  return (
    <Card>
      <h2 className="text-lg font-semibold">What can be restored</h2>
      {at === null && <p>dbpilot has not read the storage yet.</p>}
      {at !== null && ranges.length === 0 && <p>No range of time can be restored now. A complete backup from the list may still work.</p>}
      {ranges.length > 0 && <><p>Every second between these times:</p><RangeList ranges={ranges} /></>}
      {gaps.length > 0 && (
        <Note tone="warn">
          <p className="font-medium">Gaps. These times cannot be restored:</p>
          <RangeList ranges={gaps} />
        </Note>
      )}
      <p className="text-sm">{proof(lastProof)}</p>
      <p className="text-sm">
        {isProtected
          ? `Backups are locked for ${retentionDays} days. The key on the database server cannot delete them.`
          : 'Backups are not locked.'}
      </p>
      {at !== null && <p className="text-sm text-slate-600 dark:text-slate-400">{`Storage read at ${utc(at / 1000)}`}</p>}
    </Card>
  );
}

function BackUpNow({ name }: { name: string }) {
  const { role } = useUser();
  const [label, setLabel] = useState('');
  const [keep, setKeep] = useState(false);
  const { busy, error, submit } = useOperation('POST', clusterPath(name), () => ({ label, keep }));
  return (
    <Card>
      <h2 className="text-lg font-semibold">Back up now</h2>
      <form className="space-y-4" onSubmit={submit}>
        <Field label="Label" value={label} onValue={setLabel} required={false} maxLength={100} autoComplete="off" hint="For example: before version 2.0" />
        <Check label="Keep it after the retention ends" checked={keep} onChecked={setKeep} />
        {keep && role !== 'owner' && <p className="text-sm">Only an owner can change this later.</p>}
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy}>Back up now</Button>
      </form>
    </Card>
  );
}

const Check = ({ label, checked, onChecked }: { label: string; checked: boolean; onChecked(value: boolean): void }) => (
  <label className="flex min-h-6 items-center gap-2 text-sm">
    <input type="checkbox" className="size-5 shrink-0" checked={checked} onChange={(e) => onChecked(e.target.checked)} />
    {label}
  </label>
);

const BACKUP_STATUS = { done: 'Complete', error: 'Failed', broken: 'Not usable' } as const;

function BackupList({ data: { name, backups }, canKeep }: { data: BackupDetail; canKeep: boolean }) {
  return (
    <Card>
      <h2 className="text-lg font-semibold">Base backups</h2>
      {backups.length === 0 && <p>No backups were found in the storage.</p>}
      {backups.length > 0 && (
        <ul className="space-y-3">
          {backups.map((b) => (
            <li key={b.name} className="space-y-2 border-t border-slate-200 pt-3 dark:border-slate-700">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{utc(Date.parse(b.name) / 1000)}</span>
                <span className="flex gap-2">
                  {b.keep && <Badge tone="plain">Kept</Badge>}
                  <Badge tone={b.status === 'done' ? 'good' : 'error'}>{BACKUP_STATUS[b.status]}</Badge>
                </span>
              </div>
              <p className="text-sm break-words">
                {[b.label, b.status === 'done' && bytes(b.size), b.requestedBy && `by ${b.requestedBy}`].filter(Boolean).join(' · ')}
              </p>
              {canKeep && b.status === 'done' && <KeepButton path={`${clusterPath(name)}/${encodeURIComponent(b.name)}`} keep={b.keep} about={b.name} />}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function KeepButton({ path, keep, about }: { path: string; keep: boolean; about: string }) {
  const { busy, error, submit } = useOperation('PATCH', path, () => ({ keep: !keep }));
  return (
    <>
      <Button secondary busy={busy} onClick={() => void submit()}>
        {keep ? 'Use the normal retention' : 'Keep after the retention'}<span className="sr-only"> for {about}</span>
      </Button>
      <ErrorNote>{error}</ErrorNote>
    </>
  );
}

function Restore({ data }: { data: BackupDetail }) {
  const complete = data.backups.filter((b) => b.status === 'done');
  const last = data.ranges.at(-1)?.to;
  const fresh = useNewDatabase();
  const [kind, setKind] = useState<'time' | 'backup'>('time');
  const [typedTime, setTime] = useState<string | null>(null);
  const [chosen, setBackup] = useState('');
  const [isDrill, setDrill] = useState(false);
  const useTime = kind === 'time' && last !== undefined;
  const value = typedTime ?? (last === undefined ? '' : iso(last));
  const moment = Date.parse(`${value}Z`);
  const backup = chosen || complete[0]?.name;
  const { busy, error, submit } = useOperation('POST', `/api/backups/${encodeURIComponent(data.id)}/restore`, () => ({
    ...fresh.body(), isDrill,
    // Browsers leave the seconds out when they are zero.
    ...(useTime ? { time: `${iso(moment / 1000)}Z` } : { backup }),
  }));
  if (complete.length === 0) return null;
  return (
    <Card>
      <h2 className="text-lg font-semibold">Restore to a new database</h2>
      <p>{`dbpilot builds a new database on a free server. ${data.name} is not changed, and it does not have to exist any more.`}</p>
      <ErrorNote>{fresh.readError}</ErrorNote>
      {fresh.isPending && <Loading />}
      {fresh.noServer && <NoFreeServer />}
      {fresh.server && (
        <form className="space-y-4" onSubmit={submit}>
          <Labeled label="Restore">
            {(ids) => (
              <select {...ids} className={CONTROL} value={useTime ? 'time' : 'backup'} onChange={(e) => setKind(e.target.value as 'time' | 'backup')}>
                {last !== undefined && <option value="time">To a chosen second</option>}
                <option value="backup">One base backup</option>
              </select>
            )}
          </Labeled>
          {useTime ? (
            <Field label="Time in UTC" type="datetime-local" step={1} value={value} onValue={setTime}
              hint={Number.isNaN(moment) ? 'Choose a time inside the window above.' : `In your time zone: ${new Date(moment).toLocaleString()}. Changes after this second are not in the new database.`} />
          ) : (
            <Labeled label="Base backup">
              {(ids) => (
                <select {...ids} className={CONTROL} value={backup} onChange={(e) => setBackup(e.target.value)}>
                  {complete.map((b) => <option key={b.name} value={b.name}>{`${utc(Date.parse(b.name) / 1000)} ${b.label}`}</option>)}
                </select>
              )}
            </Labeled>
          )}
          <NewDatabaseFields form={fresh} />
          <Check label="This is a drill. I will delete the new database after it" checked={isDrill} onChecked={setDrill} />
          <Note tone="plain">
            The users of the database and their passwords come back as they were at that time. Allowed addresses, the DNS
            name and backups do not: set them up on the new database. Applications need its new address and CA file.
          </Note>
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" busy={busy}>Restore</Button>
        </form>
      )}
    </Card>
  );
}

function Restores({ data: { restores } }: { data: BackupDetail }) {
  if (restores.length === 0) return null;
  return (
    <Card>
      <h2 className="text-lg font-semibold">Restores so far</h2>
      <ul className="space-y-3">
        {restores.map(({ id, target, wanted, isDrill, startedAt, seconds, report }) => (
          <li key={id} className="space-y-1 border-t border-slate-200 pt-3 dark:border-slate-700">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link to={operationPath(id)} className="font-medium break-all text-teal-800 underline dark:text-teal-300">
                {`${isDrill ? 'Drill' : 'Restore'} to ${target ?? 'a removed database'}`}
              </Link>
              <Badge tone={seconds === null ? 'warn' : 'good'}>{seconds === null ? 'Not finished' : 'Data checked'}</Badge>
            </div>
            <p className="text-sm break-words">{`Wanted ${wanted.replace('T', ' ').replace('Z', '')} UTC. Started ${utc(startedAt / 1000)}`}</p>
            {seconds !== null && report && (
              <p className="text-sm break-words">
                {`Took ${seconds < 120 ? `${seconds} seconds` : duration(seconds)}. Found ${report.collections} collections, ${report.documents} documents, ${report.indexes} indexes and ${report.users} users.`}
              </p>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Settings({ data }: { data: BackupDetail }) {
  const [days, setDays] = useState(String(data.retentionDays));
  const [start, setStart] = useState(clock(data.startMinute));
  const { busy, error, submit } = useOperation('PATCH', clusterPath(data.name), () => ({ retentionDays: Number(days), startMinute: minuteOf(start) }));
  return (
    <Card>
      <h2 className="text-lg font-semibold">Settings</h2>
      <p className="text-sm break-all">{`Bucket ${data.bucket} at ${data.endpoint}, folder ${data.prefix}`}</p>
      {data.state === 'ready' && (
        <form className="space-y-4" onSubmit={submit}>
          <Schedule days={days} setDays={setDays} start={start} setStart={setStart} />
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" secondary busy={busy}>Change settings</Button>
        </form>
      )}
      <p><Link to={setupPath(data.name)} className="underline">Use new storage keys</Link></p>
    </Card>
  );
}

const minuteOf = (text: string): number => {
  const [hours = 0, minutes = 0] = text.split(':').map(Number);
  return hours * 60 + minutes;
};

const Schedule = ({ days, setDays, start, setStart }: {
  days: string; setDays(value: string): void; start: string; setStart(value: string): void;
}) => (
  <>
    <Field label="Keep backups for days" type="number" min={1} max={365} value={days} onValue={setDays}
      hint="You can restore any second of these days. They are locked for this time, so a longer time costs more storage." />
    <Field label="Daily backup at, in UTC" type="time" value={start} onValue={setStart} hint="Choose a quiet time." />
  </>
);

interface StorageForm {
  endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string; token: string;
}
const EMPTY: StorageForm = { endpoint: '', region: 'auto', bucket: '', accessKeyId: '', secretAccessKey: '', token: '' };
const storageBody = ({ token, ...rest }: StorageForm) => ({ ...rest, ...(token && { token }) });

function StorageFields({ form, setForm }: { form: StorageForm; setForm(form: StorageForm): void }) {
  const set = (key: keyof StorageForm) => (value: string) => setForm({ ...form, [key]: value });
  const isR2 = form.endpoint === '' || form.endpoint.includes('.r2.cloudflarestorage.com');
  return (
    <>
      <Field label="Storage address" type="url" value={form.endpoint} onValue={set('endpoint')} autoComplete="off"
        hint="Cloudflare R2: https://<account id>.r2.cloudflarestorage.com. Amazon S3: https://s3.<region>.amazonaws.com" />
      <Field label="Region" value={form.region} onValue={set('region')} autoComplete="off" hint="Cloudflare R2 uses “auto”." />
      <Field label="Bucket" value={form.bucket} onValue={set('bucket')} autoComplete="off" />
      <Field label="Access key ID" value={form.accessKeyId} onValue={set('accessKeyId')} autoComplete="off" />
      <Field label="Secret access key" type="password" value={form.secretAccessKey} onValue={set('secretAccessKey')} autoComplete="off"
        hint="The key needs to read and write objects in this one bucket, and nothing else." />
      {isR2 ? (
        <Field label="Cloudflare API token" type="password" value={form.token} onValue={set('token')} autoComplete="off"
          hint="With the permission “Workers R2 Storage: Edit”. dbpilot locks the backups with it. It stays on the control server." />
      ) : (
        <Note tone="warn">
          Turn on Object Lock for this bucket, in compliance mode, for at least as many days as you keep backups. Without
          it, a stolen key can delete them.
        </Note>
      )}
    </>
  );
}

export function SetUpBackups({ name }: { name: string }) {
  const { data, error: readError, isPending } = useRead<Database>(`/api/clusters/${encodeURIComponent(name)}`);
  const [form, setForm] = useState(EMPTY);
  const [days, setDays] = useState('7');
  const [start, setStart] = useState('02:00');
  const { busy, error, submit } = useOperation('POST', `${clusterPath(name)}/setup`, () =>
    ({ ...storageBody(form), retentionDays: Number(days), startMinute: minuteOf(start) }));
  return (
    <Page title={`Backup storage of ${name}`}>
      <ErrorNote>{readError?.message}</ErrorNote>
      {isPending && <Loading />}
      {data && (
        <Card>
          <p>
            dbpilot saves the whole database every day, and every change within about a minute. Use a bucket in another
            place than the server. Each database needs its own key, because the key is also on its server.
          </p>
          {data.backups && <Note tone="warn">This replaces the keys and the settings that are in use now. The bucket must stay the same.</Note>}
          <form className="space-y-4" onSubmit={submit}>
            <StorageFields form={form} setForm={setForm} />
            <Schedule days={days} setDays={setDays} start={start} setStart={setStart} />
            <ErrorNote>{error}</ErrorNote>
            <div className="flex flex-wrap gap-3">
              <Button type="submit" busy={busy}>Test and turn on</Button>
              <Link to={databasePath(name)} className={SECONDARY}>Cancel</Link>
            </div>
          </form>
        </Card>
      )}
    </Page>
  );
}

/** On the page of a database. */
export function BackupCard({ database: { id, name, backups } }: { database: Database }) {
  const { role } = useUser();
  return (
    <Card>
      <h2 className="text-lg font-semibold">Backups</h2>
      {!backups && (
        <>
          <Note tone="warn">This database has no backups. When its server is lost, the data is lost.</Note>
          {role === 'owner' ? <p><Link to={setupPath(name)} className={PRIMARY}>Set up backups</Link></p> : <p>An owner can set them up.</p>}
        </>
      )}
      {backups && (
        <>
          {backups.problem && <Note tone="error">{backups.problem}</Note>}
          <p>
            {backups.state === 'saving' ? 'The setup has not finished.'
              : backups.to === null ? 'Nothing is known to be restorable yet.' : `Can be restored up to ${utc(backups.to)}.`}
          </p>
          <p><Link to={backupPath(id)} className={SECONDARY}>See backups and restore</Link></p>
        </>
      )}
    </Card>
  );
}

/** dbpilot's own database. */
function Controller() {
  const path = '/api/controller-backup';
  const { data, error: readError } = useRead<ControllerBackup>(path, () => 15_000);
  const [form, setForm] = useState(EMPTY);
  const [changing, setChanging] = useState(false);
  const save = useSubmit(async () => {
    await request('POST', path, storageBody(form));
    setForm(EMPTY);
    setChanging(false);
    await refreshReads();
  });
  const run = useSubmit(async () => {
    await request('POST', `${path}/run`);
    await refreshReads();
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">This controller</h2>
      <p>
        dbpilot can save its own database every hour and after every change. A new control server can then take over with
        this copy and the recovery key.
      </p>
      <ErrorNote>{readError?.message}</ErrorNote>
      {data && !data.hasRecoveryKey && (
        <Note tone="warn">
          Create a recovery key first. Without it, nobody can open the copy.{' '}
          <Link to="/users" className="font-medium underline">Create a recovery key</Link>
        </Note>
      )}
      <div role="status" className="space-y-3 empty:hidden">
        {data?.problem && <Note tone="error">{data.problem}</Note>}
        {data?.bucket && <p>{data.lastAt === null ? 'Not saved since dbpilot started.' : `Last saved: ${time(new Date(data.lastAt).toISOString())}`}</p>}
      </div>
      {data?.bucket && (
        <>
          <p className="text-sm break-all">{`Bucket ${data.bucket} at ${data.endpoint}`}</p>
          {!data.isProtected && <Note tone="warn">These copies are not locked, so a stolen storage key can delete them.</Note>}
          {data.serversWithKeyFiles.length > 0 && (
            <Note tone="warn">{`The SSH keys of these servers are files on this computer, so they are not in the copy. Keep them somewhere else too: ${data.serversWithKeyFiles.join(', ')}`}</Note>
          )}
          <ErrorNote>{run.error}</ErrorNote>
          <div className="flex flex-wrap gap-3">
            <Button secondary busy={run.busy} onClick={() => void run.submit()}>Save now</Button>
            {!changing && <Button secondary onClick={() => setChanging(true)}>Change storage</Button>}
          </div>
        </>
      )}
      {data?.hasRecoveryKey && (!data.bucket || changing) && (
        <form className="space-y-4" onSubmit={save.submit}>
          <Note tone="plain">Use another bucket and another key than for your databases. Write down where this storage is: you need it when this computer is gone.</Note>
          <StorageFields form={form} setForm={setForm} />
          <ErrorNote>{save.error}</ErrorNote>
          <Button type="submit" busy={save.busy}>Test and save</Button>
        </form>
      )}
    </Card>
  );
}
