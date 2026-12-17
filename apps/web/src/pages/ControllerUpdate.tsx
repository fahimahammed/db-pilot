import { useState } from 'react';
import { request } from '../api.ts';
import { refreshReads, useRead, useSubmit } from '../data.tsx';
import { Button, Card, ErrorNote, Field, Note } from '../ui.tsx';

interface ControllerState {
  version: string;
  requested: string | null;
  result: { ok: boolean; version: string; from: string; at: number; error?: string } | null;
}
const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** FR-71: the controller updates itself to a signed release, and goes back when the new one does not start. */
export function ControllerUpdate() {
  const { data, error } = useRead<ControllerState>('/api/controller', (d) => (d?.requested ? 5_000 : false));
  const [version, setVersion] = useState('');
  const update = useSubmit(async () => {
    await request('POST', '/api/controller/update', { version });
    setVersion('');
    await refreshReads();
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">dbpilot</h2>
      <ErrorNote>{error?.message}</ErrorNote>
      {data && (
        <>
          <p>{`This controller runs dbpilot ${data.version}.`}</p>
          <div role="status">
            {data.requested && <Note tone="plain">{`Updating to ${data.requested}. The console is away for up to two minutes.`}</Note>}
          </div>
          {data.result && !data.requested && (
            <Note tone={data.result.ok ? 'good' : 'error'}>
              {data.result.ok
                ? `Updated from ${data.result.from} to ${data.result.version} at ${utc(data.result.at)}.`
                : `The update to ${data.result.version} failed at ${utc(data.result.at)}: ${data.result.error ?? ''}`}
            </Note>
          )}
          <p className="text-sm">
            Releases are listed on the dbpilot releases page. The update is checked against its signature, copies the database,
            and goes back to this version and that copy when the new one does not start within 90 seconds. Database servers keep running.
          </p>
          <form className="space-y-4" onSubmit={update.submit}>
            <Field label="Version" value={version} onValue={setVersion} autoComplete="off" pattern="\d+\.\d+\.\d+" hint="Such as 1.3.0" />
            <ErrorNote>{update.error}</ErrorNote>
            <Button type="submit" busy={update.busy}>Update dbpilot</Button>
          </form>
        </>
      )}
    </Card>
  );
}
