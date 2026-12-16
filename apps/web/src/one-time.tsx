import { createContext, useContext, useEffect, useState } from 'react';
import { reloadState, useSubmit } from './data.tsx';
import { Button, CopyButton, ErrorNote, Narrow } from './ui.tsx';

/** Something that dbpilot shows only once. */
export interface OneTime {
  title: string;
  text: string;
  secrets: string[];
}

/** Shows it above everything else, until the person says that it is stored. */
export const OneTimeContext = createContext<(secret: OneTime) => void>(() => {});
export const useShowOnce = () => useContext(OneTimeContext);

/**
 * It is kept by `App`, so a link, the Back button, or the end of the session cannot lose it.
 * Closing the tab asks first.
 */
export function OneTimePage({ secret, onStored }: { secret: OneTime; onStored(): void }) {
  const { title, text, secrets } = secret;
  const [stored, setStored] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    // The next page depends on the new state, so do not leave with the old one.
    await reloadState();
    onStored();
  });
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, []);
  const box = 'rounded-lg bg-slate-100 p-4 font-mono text-sm break-all dark:bg-slate-800';
  return (
    <Narrow title={title}>
      <p>{text} <strong>You see this only now.</strong></p>
      {secrets.length === 1
        ? <p data-testid="secret-to-store" className={box}>{secrets[0]}</p>
        : (
          <ul data-testid="secret-to-store" className={`grid gap-x-6 gap-y-1 sm:grid-cols-2 ${box}`}>
            {secrets.map((item) => <li key={item}>{item}</li>)}
          </ul>
        )}
      <CopyButton text={secrets.join('\n')} />
      <label className="flex min-h-6 items-center gap-2 text-sm">
        <input type="checkbox" className="size-5" checked={stored} onChange={(e) => setStored(e.target.checked)} />
        I saved this in a safe place
      </label>
      <ErrorNote>{error}</ErrorNote>
      <Button disabled={!stored} busy={busy} onClick={() => void submit()}>Continue</Button>
    </Narrow>
  );
}
