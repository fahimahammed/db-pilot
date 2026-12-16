import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';

/** Puts the focus on the heading of a new page or step, so that nobody is left behind. */
export function useHeadingFocus() {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return ref;
}

export function Page({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const heading = useHeadingFocus();
  return (
    <div className="space-y-6">
      <title>{`${title} · dbpilot`}</title>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold break-words">
          {title}
        </h1>
        {action}
      </div>
      {children}
    </div>
  );
}

export const Card = ({ children }: { children: ReactNode }) => (
  <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-700 dark:bg-slate-900">
    {children}
  </section>
);

const BUTTON = 'inline-flex min-h-10 items-center justify-center rounded-lg px-4 py-2 text-sm font-medium cursor-pointer aria-disabled:opacity-60 disabled:cursor-not-allowed disabled:opacity-60';
export const PRIMARY = `${BUTTON} bg-teal-700 text-white hover:bg-teal-800`;
export const SECONDARY = `${BUTTON} border border-slate-400 hover:bg-slate-100 dark:border-slate-500 dark:hover:bg-slate-800`;

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; secondary?: boolean };

/** A busy button keeps the focus. `useSubmit` ignores clicks while it works. */
export function Button({ busy = false, secondary = false, type = 'button', ...rest }: ButtonProps) {
  return (
    <button type={type} aria-disabled={busy || undefined} className={secondary ? SECONDARY : PRIMARY} {...rest} />
  );
}

export const CONTROL = 'block w-full min-h-10 rounded-lg border border-slate-500 bg-white px-3 py-2 dark:border-slate-400 dark:bg-slate-950';

/** A label with its control and an optional hint. The control gets the ids that connect them. */
export function Labeled({ label, hint, children }: {
  label: string;
  hint?: ReactNode;
  children: (ids: { id: string; 'aria-describedby': string | undefined }) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium">{label}</label>
      {children({ id, 'aria-describedby': hint ? hintId : undefined })}
      {hint && <p id={hintId} className="text-sm text-slate-600 dark:text-slate-400">{hint}</p>}
    </div>
  );
}

type FieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & {
  label: string;
  hint?: ReactNode;
  value: string;
  onValue(value: string): void;
};

export function Field({ label, hint, onValue, ...input }: FieldProps) {
  return (
    <Labeled label={label} hint={hint}>
      {(ids) => (
        <input
          {...ids} required className={CONTROL} autoCapitalize="none" spellCheck={false}
          onChange={(event) => onValue(event.target.value)} {...input}
        />
      )}
    </Labeled>
  );
}

const TONES = {
  error: 'border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100',
  warn: 'border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100',
  good: 'border-teal-300 bg-teal-50 text-teal-950 dark:border-teal-800 dark:bg-teal-950 dark:text-teal-100',
  plain: 'border-slate-300 bg-slate-100 text-slate-900 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100',
};
export type Tone = keyof typeof TONES;

export const Note = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <div className={`rounded-lg border p-3 text-sm break-words ${TONES[tone]}`}>{children}</div>
);

export const ErrorNote = ({ children }: { children: ReactNode }) =>
  children ? <div role="alert"><Note tone="error">{children}</Note></div> : null;

export const Badge = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <span className={`inline-block rounded-full border px-2.5 py-0.5 text-xs font-medium ${TONES[tone]}`}>{children}</span>
);

export const Loading = () => <p className="text-slate-600 dark:text-slate-400">Loading…</p>;

export const time = (iso: string): string => new Date(iso).toLocaleString();

export function CopyButton({ text }: { text: string }) {
  const [result, setResult] = useState('');
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setResult('Copied'),
      () => setResult('Copying is not allowed here. Select the text and copy it'),
    );
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button secondary onClick={() => void copy()}>Copy</Button>
      <span role="status" className="text-sm">{result}</span>
    </div>
  );
}

/** For secrets that dbpilot shows only once. Closing the tab too early asks first. */
export function KeepSafe({ secrets, onStored }: { secrets: string[]; onStored(): void }) {
  const [stored, setStored] = useState(false);
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, []);
  const box = 'rounded-lg bg-slate-100 p-4 font-mono text-sm break-all dark:bg-slate-800';
  return (
    <div className="space-y-4">
      {secrets.length === 1
        ? <p data-testid="secret-to-store" className={box}>{secrets[0]}</p>
        : (
          <ul data-testid="secret-to-store" className={`grid gap-x-6 gap-y-1 sm:grid-cols-2 ${box}`}>
            {secrets.map((secret) => <li key={secret}>{secret}</li>)}
          </ul>
        )}
      <CopyButton text={secrets.join('\n')} />
      <label className="flex min-h-6 items-center gap-2 text-sm">
        <input type="checkbox" className="size-5" checked={stored} onChange={(e) => setStored(e.target.checked)} />
        I stored them in a safe place
      </label>
      <Button disabled={!stored} onClick={onStored}>Continue</Button>
    </div>
  );
}
