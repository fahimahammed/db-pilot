import { useState } from 'react';
import { request } from '../api.ts';
import { refreshReads, useRead, useSubmit } from '../data.tsx';
import { Button, Card, ErrorNote, Field, Note, Page } from '../ui.tsx';

export function Dns() {
  const { data, error: readError } = useRead<{ zone: string | null }>('/api/dns');
  const [zone, setZone] = useState('');
  const [token, setToken] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/dns', { zone, token });
    setToken('');
    await refreshReads();
  });
  return (
    <Page title="Cloudflare DNS">
      <ErrorNote>{readError?.message}</ErrorNote>
      <div role="status">
        {data?.zone && <Note tone="good">{`dbpilot can change ${data.zone}. Open a database to give it a name.`}</Note>}
      </div>
      <Card>
        <p>
          In Cloudflare, create an API token with the permissions <strong>Zone: Read</strong> and <strong>DNS: Edit</strong>,
          for this one zone only. dbpilot changes only records that it created itself.
        </p>
        <form className="space-y-4" onSubmit={submit}>
          <Field label="Zone" value={zone} onValue={setZone} autoComplete="off" hint="Your domain, for example example.com" />
          <Field label="API token" type="password" value={token} onValue={setToken} autoComplete="off"
            hint="It is stored encrypted and never shown again." />
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" busy={busy}>Check and save</Button>
        </form>
      </Card>
    </Page>
  );
}
