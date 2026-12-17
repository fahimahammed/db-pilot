import { useState } from 'react';
import { type Alert, type Alerts as AlertsData, request } from '../api.ts';
import { refreshReads, useRead, useSubmit, useUser } from '../data.tsx';
import { Badge, Button, Card, CONTROL, ErrorNote, Field, Labeled, Loading, Note, Page } from '../ui.tsx';

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export function Alerts() {
  const { role } = useUser();
  const { data, error, isPending } = useRead<AlertsData>('/api/alerts', () => 15_000);
  return (
    <Page title="Alerts">
      <ErrorNote>{error?.message}</ErrorNote>
      {isPending && <Loading />}
      {data && (
        <>
          <Problems open={data.open} recent={data.recent} />
          <Mail data={data} canChange={role === 'owner'} />
          <Heartbeat data={data} canChange={role === 'owner'} />
        </>
      )}
    </Page>
  );
}

function Problems({ open, recent }: { open: Alert[]; recent: Alert[] }) {
  return (
    <Card>
      <h2 className="text-lg font-semibold">Open problems</h2>
      {open.length === 0 ? <p>None. dbpilot looks every minute.</p> : (
        <ul className="space-y-2">
          {open.map((a) => <li key={a.key} className="break-words"><Badge tone="error">Open</Badge>{` ${a.text} Since ${utc(a.openedAt)}.`}</li>)}
        </ul>
      )}
      <h3 className="font-semibold">Recent</h3>
      {recent.length === 0 ? <p className="text-sm">Nothing yet.</p> : (
        <ul className="space-y-1 text-sm">
          {recent.map((a) => (
            <li key={`${a.key}-${a.openedAt}`} className="break-words">
              {a.kind === 'event' ? `${utc(a.openedAt)}: ${a.text}` : `${a.text} From ${utc(a.openedAt)} to ${utc(a.closedAt ?? a.openedAt)}.`}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Mail({ data: { mail }, canChange }: { data: AlertsData; canChange: boolean }) {
  const [host, setHost] = useState(mail?.host ?? '');
  const [port, setPort] = useState(String(mail?.port ?? 587));
  const [security, setSecurity] = useState(mail?.security ?? 'starttls');
  const [username, setUsername] = useState(mail?.username ?? '');
  const [password, setPassword] = useState('');
  const [sender, setSender] = useState(mail?.sender ?? '');
  const [recipients, setRecipients] = useState(mail?.recipients.join(', ') ?? '');
  const [tested, setTested] = useState(false);
  const save = useSubmit(async () => {
    await request('PUT', '/api/alerts/mail', {
      host, port: Number(port), security, username, password, sender,
      recipients: recipients.split(/[\s,;]+/).filter(Boolean),
    });
    setPassword('');
    await refreshReads();
  });
  const test = useSubmit(async () => {
    setTested(false);
    await request('POST', '/api/alerts/mail/test');
    setTested(true);
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">Email</h2>
      <p>One email for each minute in which something changed: new problems, problems that are solved, and failovers. Open problems are repeated once a day.</p>
      {!mail && <Note tone="warn">No email is set up, so nobody hears about problems.</Note>}
      {mail?.error && <Note tone="error">{`The last email could not be sent: ${mail.error}. dbpilot tries again every minute.`}</Note>}
      {mail && !canChange && <p className="text-sm break-words">{`Sent through ${mail.host} to ${mail.recipients.join(', ')}.`}</p>}
      {canChange && (
        <form className="space-y-4" onSubmit={save.submit}>
          <Field label="Mail server" value={host} onValue={setHost} autoComplete="off" hint="Such as smtp.postmarkapp.com or email-smtp.eu-central-1.amazonaws.com" />
          <Field label="Port" type="number" min={1} max={65535} value={port} onValue={setPort} />
          <Labeled label="Encryption">
            {(ids) => (
              <select {...ids} className={CONTROL} value={security} onChange={(e) => setSecurity(e.target.value as 'tls' | 'starttls')}>
                <option value="starttls">STARTTLS, usually port 587</option>
                <option value="tls">TLS from the start, usually port 465</option>
              </select>
            )}
          </Labeled>
          <Field label="User name" value={username} onValue={setUsername} required={false} autoComplete="off" />
          <Field label="Password" type="password" value={password} onValue={setPassword} required={false} autoComplete="new-password"
            hint={mail?.hasPassword ? 'Leave it empty to keep the saved one.' : 'Stored encrypted. It is never shown again.'} />
          <Field label="From" type="email" value={sender} onValue={setSender} autoComplete="off" />
          <Field label="To" value={recipients} onValue={setRecipients} autoComplete="off" hint="One or more addresses, separated by commas." />
          <ErrorNote>{save.error}</ErrorNote>
          <Button type="submit" busy={save.busy}>Save email</Button>
        </form>
      )}
      {canChange && mail && (
        <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-700">
          <p className="text-sm">An untested alert is not an alert. Check that the message arrives, also in the spam folder.</p>
          <ErrorNote>{test.error}</ErrorNote>
          <div role="status">{tested && <Note tone="good">The mail server accepted the test message.</Note>}</div>
          <Button secondary busy={test.busy} onClick={() => void test.submit()}>Send a test message</Button>
        </div>
      )}
    </Card>
  );
}

function Heartbeat({ data: { heartbeat }, canChange }: { data: AlertsData; canChange: boolean }) {
  const [url, setUrl] = useState('');
  const save = useSubmit(async () => {
    await request('PUT', '/api/alerts/heartbeat', { url });
    setUrl('');
    await refreshReads();
  });
  const remove = useSubmit(async () => {
    await request('DELETE', '/api/alerts/heartbeat');
    await refreshReads();
  });
  return (
    <Card>
      <h2 className="text-lg font-semibold">Heartbeat</h2>
      <p>
        dbpilot cannot email you when it is stopped itself. Create a check at an outside service such as Healthchecks.io or
        Better Stack, set it to expect a call every minute, and enter its address here. The service alerts you when the calls stop.
      </p>
      {heartbeat.host === null
        ? <Note tone="warn">No heartbeat is set up.</Note>
        : (
          <p className="break-words">
            {`Calls ${heartbeat.host} every minute. `}
            {heartbeat.lastAt === null ? 'No call has succeeded yet.' : `The last call succeeded at ${utc(heartbeat.lastAt)}.`}
          </p>
        )}
      {heartbeat.error && <Note tone="error">{`The last call failed: ${heartbeat.error}`}</Note>}
      {canChange && (
        <form className="space-y-4" onSubmit={save.submit}>
          <Field label="Address of the check" type="url" value={url} onValue={setUrl} autoComplete="off"
            hint="It starts with https://. Its secret part is stored encrypted, and only the host is shown." />
          <ErrorNote>{save.error}</ErrorNote>
          <Button type="submit" busy={save.busy}>Save heartbeat</Button>
        </form>
      )}
      {canChange && heartbeat.host !== null && (
        <>
          <ErrorNote>{remove.error}</ErrorNote>
          <Button secondary busy={remove.busy} onClick={() => void remove.submit()}>Stop the heartbeat</Button>
        </>
      )}
    </Card>
  );
}
