import { useState } from 'react';
import { type Database, request, type Started } from '../api.ts';
import { refreshReads, useSubmit, useUser } from '../data.tsx';
import { navigate } from '../router.tsx';
import { Button, Card, CONTROL, ErrorNote, Labeled, Note } from '../ui.tsx';
import { operationPath } from './Databases.tsx';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** FR-70: tested MongoDB patches, by hand or in a weekly window. */
export function Updates({ database }: { database: Database }) {
  const { role } = useUser();
  const { name, version, updateAvailable, maintenance, members } = database;
  const apiPath = `/api/clusters/${encodeURIComponent(name)}`;
  const isShort = members.length < 3;
  const [accept, setAccept] = useState(false);
  const update = useSubmit(async () => {
    const { operationId } = await request<Started>('POST', `${apiPath}/update`, { version: updateAvailable, acceptDowntime: accept });
    navigate(operationPath(operationId));
  });
  const [weekday, setWeekday] = useState(String(maintenance.weekday));
  const [hour, setHour] = useState(String(maintenance.hour));
  const [auto, setAuto] = useState(maintenance.auto);
  const [allowDowntime, setAllowDowntime] = useState(maintenance.allowDowntime);
  const [notBefore, setNotBefore] = useState(maintenance.notBefore === null ? '' : new Date(maintenance.notBefore).toISOString().slice(0, 10));
  const [saved, setSaved] = useState(false);
  const save = useSubmit(async () => {
    setSaved(false);
    await request('PUT', `${apiPath}/maintenance`, {
      weekday: Number(weekday), hour: Number(hour), auto, allowDowntime,
      notBefore: notBefore === '' ? null : `${notBefore}T00:00:00Z`,
    });
    setSaved(true);
    await refreshReads();
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">Updates</h2>
      <p>
        {`MongoDB ${version}. `}
        {updateAvailable ? `${updateAvailable} passed dbpilot's tests and can be installed.` : 'This is the newest version that passed dbpilot\'s tests.'}
      </p>
      {updateAvailable && (
        <form className="space-y-3" onSubmit={update.submit}>
          <p className="text-sm">
            {isShort
              ? 'With fewer than three servers, each server restarts in turn and the database stops for some seconds.'
              : 'Each server is restarted in turn, the primary last after it handed over. Applications see one short pause in writes.'}
            {' '}dbpilot stops at the first server that does not come back, and the others stay on the old version.
          </p>
          {isShort && (
            <label className="flex min-h-6 items-center gap-2 text-sm">
              <input type="checkbox" className="size-5 shrink-0" checked={accept} onChange={(e) => setAccept(e.target.checked)} />
              I accept that the database stops for some seconds
            </label>
          )}
          <ErrorNote>{update.error}</ErrorNote>
          <Button type="submit" busy={update.busy}>{`Update to ${updateAvailable}`}</Button>
        </form>
      )}
      <form className="space-y-4 border-t border-slate-200 pt-4 dark:border-slate-700" onSubmit={save.submit}>
        <h3 className="font-semibold">Weekly window</h3>
        <p className="text-sm">
          In this hour, dbpilot installs a newer tested patch by itself, but only when every server is healthy and caught up, a
          backup is less than 26 hours old, and nothing else runs. Otherwise it skips the week and sends an alert.
        </p>
        <label className="flex min-h-6 items-center gap-2 text-sm">
          <input type="checkbox" className="size-5 shrink-0" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
          Install tested patches in this window
        </label>
        <Labeled label="Day">
          {(ids) => (
            <select {...ids} className={CONTROL} value={weekday} onChange={(e) => setWeekday(e.target.value)}>
              {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
          )}
        </Labeled>
        <Labeled label="Hour, in UTC">
          {(ids) => (
            <select {...ids} className={CONTROL} value={hour} onChange={(e) => setHour(e.target.value)}>
              {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{`${String(h).padStart(2, '0')}:00 to ${String(h).padStart(2, '0')}:59`}</option>)}
            </select>
          )}
        </Labeled>
        <Labeled label="Not before" hint="To hold updates back, for example during an important week. Empty: no limit.">
          {(ids) => <input {...ids} type="date" className={CONTROL} value={notBefore} onChange={(e) => setNotBefore(e.target.value)} />}
        </Labeled>
        {isShort && (
          <label className="flex min-h-6 items-center gap-2 text-sm">
            <input type="checkbox" className="size-5 shrink-0" checked={allowDowntime} disabled={role !== 'owner' && !maintenance.allowDowntime}
              onChange={(e) => setAllowDowntime(e.target.checked)} />
            {`Allow updates that stop the database for some seconds${role === 'owner' ? '' : '. Only an owner can turn this on'}`}
          </label>
        )}
        {maintenance.lastRunAt !== null && <p className="text-sm">{`The window was last used at ${utc(maintenance.lastRunAt)}.`}</p>}
        <ErrorNote>{save.error}</ErrorNote>
        <div aria-live="polite">{saved && <Note tone="good">The window is saved.</Note>}</div>
        <Button type="submit" secondary busy={save.busy}>Save window</Button>
      </form>
    </Card>
  );
}
