import { useState } from 'react';
import { ApiError, type Database, type Level, type Member, request, type Server, type Started } from '../api.ts';
import { useRead, useSubmit, useUser } from '../data.tsx';
import { navigate } from '../router.tsx';
import { Badge, Button, Card, CONTROL, ErrorNote, Field, Labeled, Note, time } from '../ui.tsx';
import { duration } from '../units.ts';
import { operationPath } from './Databases.tsx';

const apiPath = (name: string): string => `/api/clusters/${encodeURIComponent(name)}`;

/** What a person should expect when one server stops. Never more than is true. */
export const LEVEL_TEXT: Record<Level, string> = {
  high: 'Three servers. When one stops, another takes over within some seconds, and writes that were confirmed by a majority stay.',
  reduced: 'Highly available, but one server is missing. When another one stops too, writes stop.',
  copy: 'Two servers, not highly available. The second one holds a copy, but when the first one stops, writes stop.',
  single: 'One server, not highly available: when it stops, the database stops.',
  stopped: 'Writes have stopped, because most servers do not answer.',
  unknown: 'dbpilot has not measured this database yet. It does this every minute.',
};

/** Before the first measurement, the number of servers already says what is not true. */
export function levelText({ level, servers }: { level: Level; servers: string[] }): string {
  if (level !== 'unknown' || servers.length > 2) return LEVEL_TEXT[level];
  return `${servers.length === 1 ? LEVEL_TEXT.single : LEVEL_TEXT.copy} ${LEVEL_TEXT.unknown}`;
}

const STATE: Record<Member['state'], { label: string; tone: 'good' | 'warn' | 'error' | 'plain' }> = {
  primary: { label: 'Primary, accepts writes', tone: 'good' },
  secondary: { label: 'Secondary', tone: 'good' },
  copying: { label: 'Copying data', tone: 'warn' },
  away: { label: 'Does not answer', tone: 'error' },
  other: { label: 'Not ready', tone: 'warn' },
  unknown: { label: 'Unknown', tone: 'plain' },
};

/** Starts an operation and shows its steps. A placement that needs a person asks once more. */
function useStart(method: 'POST' | 'DELETE', path: string, body: (accept: boolean) => object | undefined) {
  const [warning, setWarning] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const form = useSubmit(async () => {
    try {
      const { operationId } = await request<Started>(method, path, body(accepted));
      navigate(operationPath(operationId));
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'not_confirmed' && /accept/.test(error.message))) throw error;
      setWarning(error.message);
    }
  });
  const accept = warning && (
    <div className="space-y-2">
      <Note tone="warn">{warning}</Note>
      <label className="flex min-h-6 items-center gap-2 text-sm">
        <input type="checkbox" className="size-5 shrink-0" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
        I accept this. One problem there can stop more than one server
      </label>
    </div>
  );
  return { ...form, accept };
}

interface Place {
  server: string;
  address: string;
  publicAddress: string;
}
const isIp = (host: string): boolean => /^\d+\.\d+\.\d+\.\d+$/.test(host);
export const placeBody = ({ server, address, publicAddress }: Place) => ({ server, address, ...(publicAddress && { publicAddress }) });

/** Fields for one more server. `taken` are servers that other fields of the same form use. */
export function PlaceFields({ label, free, place, onPlace }: { label: string; free: Server[]; place: Place; onPlace(place: Place): void }) {
  const choose = (name: string) => {
    const host = free.find((s) => s.name === name)?.host ?? '';
    onPlace({ server: name, address: isIp(host) ? host : '', publicAddress: '' });
  };
  return (
    <fieldset className="space-y-3">
      <legend className="font-medium">{label}</legend>
      <Labeled label={`${label}: server`}>
        {(ids) => (
          <select {...ids} className={CONTROL} value={place.server} onChange={(e) => choose(e.target.value)}>
            <option value="">Choose a server</option>
            {free.map((s) => <option key={s.id} value={s.name}>{`${s.name} (${s.host}${s.location ? `, ${s.location}` : ''})`}</option>)}
          </select>
        )}
      </Labeled>
      <Field label={`${label}: own IPv4 address`} value={place.address} onValue={(address) => onPlace({ ...place, address })}
        hint="The address that the other servers use to reach it. On AWS EC2 this is the private address." />
      <Field label={`${label}: public IPv4 address, if it is another one`} value={place.publicAddress} required={false}
        onValue={(publicAddress) => onPlace({ ...place, publicAddress })} />
    </fieldset>
  );
}

export const EMPTY_PLACE: Place = { server: '', address: '', publicAddress: '' };
export function useFreeServers() {
  const { data } = useRead<{ servers: Server[] }>('/api/servers');
  return data?.servers.filter((s) => s.usedBy === null) ?? [];
}

export function Members({ database, canChange }: { database: Database; canChange: boolean }) {
  const { name, members, elections } = database;
  const hasPrimary = members.some((m) => m.state === 'primary');
  return (
    <Card>
      <h2 className="text-lg font-semibold">Servers</h2>
      <p>{levelText(database)}</p>
      <ul className="space-y-3">
        {members.map((member) => (
          <MemberItem key={member.name} database={database} member={member} canChange={canChange} />
        ))}
      </ul>
      {canChange && members.length === 3 && hasPrimary && <Switchover name={name} />}
      {canChange && members.length < 3 && !members.some((m) => m.isJoining) && <Grow database={database} />}
      <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-700">
        <h3 className="font-semibold">Changes of the primary</h3>
        {elections.length === 0
          ? <p className="text-sm">None seen yet.</p>
          : (
            <ul className="space-y-1 text-sm">
              {elections.map((e) => (
                <li key={`${e.primary}-${e.at}`}>{`${time(new Date(e.at).toISOString())}: ${e.primary} became primary`}</li>
              ))}
            </ul>
          )}
        <p className="text-sm">Applications see a short pause in writes, usually under 12 seconds. Writes with w: "majority" are never lost.</p>
      </div>
    </Card>
  );
}

function MemberItem({ database, member, canChange }: { database: Database; member: Member; canChange: boolean }) {
  const { name, state, votes, lagSeconds, problem, server, location, isJoining, lastWriteAt } = member;
  const [doing, setDoing] = useState<'replace' | 'remove' | null>(null);
  const facts = [
    server, location, votes ? 'votes' : 'does not vote',
    lagSeconds === null || state === 'primary' ? '' : `${lagSeconds < 120 ? `${Math.round(lagSeconds)} seconds` : duration(lagSeconds)} behind`,
    lastWriteAt === null ? '' : `last write ${time(new Date(lastWriteAt).toISOString())}`,
  ].filter(Boolean).join(' · ');
  return (
    <li className="space-y-2 border-t border-slate-200 pt-3 dark:border-slate-700">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{name}</span>
        <Badge tone={STATE[state].tone}>{isJoining && state !== 'copying' ? 'Joining' : STATE[state].label}</Badge>
      </div>
      <p className="text-sm break-words">{facts}</p>
      {problem && <p className="text-sm break-words">{problem}</p>}
      {canChange && doing === null && (
        <div className="flex flex-wrap gap-3">
          <Button secondary onClick={() => setDoing('replace')}>Replace<span className="sr-only"> {name}</span></Button>
          {database.members.length > 1 && <Button secondary onClick={() => setDoing('remove')}>Remove<span className="sr-only"> {name}</span></Button>}
        </div>
      )}
      {doing && <Leave database={database} member={member} replace={doing === 'replace'} onCancel={() => setDoing(null)} />}
    </li>
  );
}

function Leave({ database, member, replace, onCancel }: { database: Database; member: Member; replace: boolean; onCancel(): void }) {
  const free = useFreeServers();
  const [place, setPlace] = useState<Place>(EMPTY_PLACE);
  const [confirm, setConfirm] = useState('');
  const [serverIsGone, setGone] = useState(member.state === 'away');
  const path = `${apiPath(database.name)}/members/${member.name}`;
  const { busy, error, submit, accept } = useStart(replace ? 'POST' : 'DELETE', replace ? `${path}/replace` : path, (acceptPlacement) =>
    replace ? { ...placeBody(place), confirm, serverIsGone, acceptPlacement } : { confirm, serverIsGone });
  const count = database.members.length;
  return (
    <form className="space-y-4" onSubmit={submit}>
      <Note tone="warn">
        {replace
          ? `The new server copies all data first and gets a vote before ${member.name} loses its own, so the database keeps working. That can take hours for much data.`
          : count === 3
            ? `Two servers stay. They are not highly available: when either one stops, writes stop.`
            : `${member.name} stops being part of the database.`}
        {' '}{`dbpilot stops MongoDB on ${member.server}, if it can reach it. The data stays there, and ${member.server} cannot hold another database until you install it again.`}
      </Note>
      {replace && (free.length === 0
        ? <Note tone="warn">There is no free server. Add one first.</Note>
        : <PlaceFields label="New server" free={free} place={place} onPlace={setPlace} />)}
      <label className="flex min-h-6 items-center gap-2 text-sm">
        <input type="checkbox" className="size-5 shrink-0" checked={serverIsGone} onChange={(e) => setGone(e.target.checked)} />
        {`${member.server} is destroyed, and I deleted it at the provider. It will never start again`}
      </label>
      <Field label={`Type ${member.name} to confirm`} value={confirm} onValue={setConfirm} autoComplete="off" />
      {accept}
      <ErrorNote>{error}</ErrorNote>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" busy={busy}>{replace ? `Replace ${member.name}` : `Remove ${member.name}`}</Button>
        <Button secondary onClick={onCancel}>Keep<span className="sr-only"> {member.name}</span></Button>
      </div>
    </form>
  );
}

function Switchover({ name }: { name: string }) {
  const { busy, error, submit } = useStart('POST', `${apiPath(name)}/switchover`, () => undefined);
  return (
    <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-700">
      <h3 className="font-semibold">Switch the primary</h3>
      <p className="text-sm">
        Another server that has all data becomes primary, for example before work on this one. Nothing restarts. Writes pause for some seconds.
      </p>
      <ErrorNote>{error}</ErrorNote>
      <Button secondary busy={busy} onClick={() => void submit()}>Switch the primary</Button>
    </div>
  );
}

function Grow({ database }: { database: Database }) {
  const free = useFreeServers();
  const missing = 3 - database.members.length;
  const [places, setPlaces] = useState<Place[]>(Array.from({ length: missing }, () => EMPTY_PLACE));
  const chosen = places.filter((p) => p.server !== '');
  const { busy, error, submit, accept } = useStart('POST', `${apiPath(database.name)}/members`, (acceptPlacement) =>
    ({ servers: chosen.map(placeBody), acceptPlacement }));
  const result = database.members.length + chosen.length;
  return (
    <form className="space-y-4 border-t border-slate-200 pt-4 dark:border-slate-700" onSubmit={submit}>
      <h3 className="font-semibold">Add servers</h3>
      <p className="text-sm">
        New servers copy all data while the database keeps working. They vote only when they have all of it.
        Use servers in other places, so one problem cannot stop two of them.
      </p>
      {free.length === 0 && <Note tone="warn">There is no free server. Add one first.</Note>}
      {free.length > 0 && places.map((place, i) => (
        <PlaceFields key={i} label={`Server ${database.members.length + i + 1}`} free={free.filter((s) => s.name === place.server || !places.some((p) => p.server === s.name))}
          place={place} onPlace={(next) => setPlaces(places.map((p, j) => (j === i ? next : p)))} />
      ))}
      {result === 2 && <Note tone="warn">Two servers are not highly available. Add a third one to get there.</Note>}
      {accept}
      <ErrorNote>{error}</ErrorNote>
      <Button type="submit" busy={busy}>Add servers</Button>
    </form>
  );
}

/** Only for a database without a majority, and only by an owner. */
export function Recover({ database }: { database: Database }) {
  const { role } = useUser();
  const answering = database.members.filter((m) => m.state !== 'away' && m.state !== 'unknown');
  const [survivor, setSurvivor] = useState(answering[0]?.name ?? database.members[0]?.name ?? '');
  const [confirm, setConfirm] = useState('');
  const [destroyed, setDestroyed] = useState(false);
  const { busy, error, submit } = useStart('POST', `${apiPath(database.name)}/recover`, () => {
    if (!destroyed) throw new Error('Confirm first that the other servers are destroyed.');
    return { survivor, confirm, othersAreDestroyed: true };
  });
  if (database.level !== 'stopped') return null;
  const chosen = database.members.find((m) => m.name === survivor);
  const backupEnd = database.backups?.to;
  return (
    <Card>
      <h2 className="text-lg font-semibold">Writes have stopped</h2>
      <p>
        Most servers of this database do not answer, so MongoDB refuses writes. That protects the data. The best way back is to start
        one of the missing servers again: the database then repairs itself, and nothing is lost.
      </p>
      {role !== 'owner' && <p>Only an owner can do more.</p>}
      {role === 'owner' && (
        <form className="space-y-4" onSubmit={submit}>
          <p>
            Only when the other servers are destroyed for good: dbpilot can go on with one server that is left. Writes that only the lost
            servers had are then gone. A restore from the backup is the other choice.
          </p>
          <Labeled label="Server that is left">
            {(ids) => (
              <select {...ids} className={CONTROL} value={survivor} onChange={(e) => setSurvivor(e.target.value)}>
                {database.members.map((m) => <option key={m.name} value={m.name}>{`${m.name} on ${m.server}`}</option>)}
              </select>
            )}
          </Labeled>
          <Note tone="warn">
            <ul className="list-disc space-y-1 pl-5">
              <li>{`Last write on ${survivor}: ${chosen?.lastWriteAt ? time(new Date(chosen.lastWriteAt).toISOString()) : 'unknown'}.`}</li>
              <li>{`End of the backup window: ${backupEnd ? time(new Date(backupEnd * 1000).toISOString()) : 'no backups'}.`}</li>
              <li>Writes after the older of these two times may be lost.</li>
              <li>If a lost server starts again later, it holds another version of the data. Delete it at the provider first.</li>
            </ul>
          </Note>
          <label className="flex min-h-6 items-center gap-2 text-sm">
            <input type="checkbox" className="size-5 shrink-0" checked={destroyed} onChange={(e) => setDestroyed(e.target.checked)} />
            The other servers are destroyed, and I deleted them at the provider
          </label>
          <Field label={`Type ${database.name} to confirm`} value={confirm} onValue={setConfirm} autoComplete="off" />
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" busy={busy}>{`Go on with ${survivor} only`}</Button>
        </form>
      )}
    </Card>
  );
}
