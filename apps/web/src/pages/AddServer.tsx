import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import { request } from '../api.ts';
import { refreshReads, useSubmit } from '../data.tsx';
import { navigate } from '../router.tsx';
import { Button, Card, CONTROL, ErrorNote, Field, FocusNote, Labeled, Page, useHeadingFocus } from '../ui.tsx';

interface Details {
  name: string;
  host: string;
  port: string;
  username: string;
  location: string;
  privateKey: string;
}

const FILE = 'block w-full text-sm file:mr-3 file:min-h-10 file:cursor-pointer file:rounded-lg file:border file:border-solid file:border-slate-400 file:px-4 file:font-medium';

export function AddServer() {
  const [details, setDetails] = useState<Details>({ name: '', host: '', port: '22', username: 'dbpilot', location: '', privateKey: '' });
  // It belongs to the address above. Going back removes it, so it is never used for another address.
  const [hostKey, setHostKey] = useState<string | null>(null);
  return (
    <Page title="Add server">
      {hostKey === null
        ? <DetailsForm details={details} onChange={setDetails} onScanned={setHostKey} />
        : <Compare details={details} hostKey={hostKey} onBack={() => setHostKey(null)} />}
    </Page>
  );
}

function DetailsForm({ details, onChange, onScanned }: {
  details: Details;
  onChange(details: Details): void;
  onScanned(hostKey: string): void;
}) {
  const heading = useHeadingFocus();
  const set = (key: keyof Details) => (value: string) => onChange({ ...details, [key]: value });
  const { busy, error, submit } = useSubmit(async () => {
    const { hostKey } = await request<{ hostKey: string }>('POST', '/api/servers/scan', {
      host: details.host, port: Number(details.port),
    });
    // The fingerprint belongs to what was sent.
    onChange(details);
    onScanned(hostKey);
  });
  const readFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file && !busy) set('privateKey')(await file.text());
  };
  return (
    <Card>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">Server details</h2>
      <form className="space-y-4" onSubmit={submit}>
        <Field label="Name" readOnly={busy} value={details.name} onValue={set('name')} autoComplete="off" maxLength={32}
          pattern="[a-z][a-z0-9\-]*" title="Start with a letter, then use a-z, 0-9 and -"
          hint="Your own name for it, such as db1. Use a-z, 0-9 and -" />
        <Field label="IP address or host name" readOnly={busy} value={details.host} onValue={set('host')} autoComplete="off"
          hint="As the control server reaches it. Prefer the private address" />
        <Field label="SSH port" readOnly={busy} value={details.port} onValue={set('port')} type="number" min={1} max={65535} autoComplete="off" />
        <Field label="Login user" readOnly={busy} value={details.username} onValue={set('username')} autoComplete="off" />
        <Field label="Place" readOnly={busy} value={details.location} onValue={set('location')} autoComplete="off" maxLength={60} required={false}
          hint="Such as the provider and its zone, like hetzner fsn1-dc14. dbpilot warns when two servers of a database share a place." />
        <Labeled label="Private SSH key" hint="Sent to the controller and stored encrypted. It must have no passphrase.">
          {(ids) => (
            // Without spellCheck={false}, some browsers send the text to an online spelling service.
            <textarea {...ids} required readOnly={busy} rows={5} autoComplete="off" spellCheck={false}
              className={`${CONTROL} font-mono text-xs`} value={details.privateKey}
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              onChange={(event) => set('privateKey')(event.target.value)} />
          )}
        </Labeled>
        <Labeled label="Choose a key file" hint="Or paste the key above.">
          {(ids) => <input {...ids} type="file" className={FILE} onChange={(event) => void readFile(event)} />}
        </Labeled>
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy}>{busy ? 'Asking the server…' : 'Show fingerprint'}</Button>
      </form>
    </Card>
  );
}

function Compare({ details, hostKey, onBack }: { details: Details; hostKey: string; onBack(): void }) {
  const heading = useHeadingFocus();
  const [refused, setRefused] = useState(false);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/servers', { ...details, port: Number(details.port), hostKey });
    await refreshReads();
    // Someone who went to another page in the meantime stays there.
    if (open.current) navigate('/servers');
  });
  return (
    <Card>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">Compare the fingerprint</h2>
      <p className="break-words">{`${details.name}, ${details.username}@${details.host}, port ${details.port}, answered with this fingerprint:`}</p>
      <p data-testid="fingerprint" className="rounded-lg bg-slate-100 p-4 font-mono break-all dark:bg-slate-800">{hostKey}</p>
      <p>
        Open the server in your provider’s web console, not over SSH, and run this command. The two values must be
        exactly the same. If not, you may be connected to another machine.
      </p>
      <pre className="rounded-lg bg-slate-100 p-4 text-sm break-all whitespace-pre-wrap dark:bg-slate-800">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</pre>
      {refused
        ? (
          <div role="alert">
            <FocusNote tone="error">
              Nothing was saved, and dbpilot did not log in. Check the address. If it is right, someone may be between
              you and the server.
            </FocusNote>
          </div>
        )
        : <ErrorNote>{error}</ErrorNote>}
      <div className="flex flex-wrap gap-3">
        {!refused && (
          <>
            <Button busy={busy} onClick={() => void submit()}>It matches, add server</Button>
            <Button secondary disabled={busy} onClick={() => setRefused(true)}>It does not match</Button>
          </>
        )}
        <Button secondary disabled={busy} onClick={onBack}>Back</Button>
      </div>
    </Card>
  );
}
