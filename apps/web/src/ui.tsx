import {
  type ButtonHTMLAttributes,
  type KeyboardEvent,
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

/** For a note or heading that appears in place of the button that was pressed. */
export const FocusNote = ({ tone, children }: { tone: Tone; children: ReactNode }) => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return <div ref={ref} tabIndex={-1} className={`outline-none ${NOTE} ${TONES[tone]}`}>{children}</div>;
};

export function Page({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const heading = useHeadingFocus();
  return (
    <div className="space-y-6">
      <title>{`${title} · dbpilot`}</title>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading} tabIndex={-1} className="text-[28px] leading-tight font-medium break-words">
          {title}
        </h1>
        {action}
      </div>
      {children}
    </div>
  );
}

export const Card = ({ children }: { children: ReactNode }) => (
  <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 dark:border-white/8 dark:bg-slate-900">
    {children}
  </section>
);

/** Real things dbpilot does, as the README promises them. */
const PROMISES = [
  'One server, or three with automatic failover',
  'TLS, users and a closed firewall on every server',
  'Backups with point-in-time restore',
];

const Check = () => (
  <svg aria-hidden="true" viewBox="0 0 20 20" className="mt-0.5 size-5 shrink-0">
    <circle cx="10" cy="10" r="10" fill="#9bf23b" fillOpacity="0.14" />
    <path d="M6 10.5l2.5 2.5L14 7.5" stroke="#9bf23b" strokeWidth="1.75" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/**
 * The pages before the console: setup, sign-in, invite and 2FA. Anyone who can reach the controller
 * sees them, so they show nothing about this installation. `intro` says in one line what to do.
 * They fill the window and never scroll as a page: a long form scrolls inside its own column.
 */
export const Narrow = ({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) => (
  <div className="h-dvh overflow-hidden lg:grid lg:grid-cols-[minmax(0,6fr)_minmax(0,5fr)]">
    <aside className="hidden h-dvh min-h-0 flex-col gap-8 overflow-hidden bg-[#0e140c] px-12 py-10 text-slate-100 lg:flex">
      <img src={logoOnDark} alt="dbpilot" className="h-9 w-auto shrink-0 self-start" />
      <div className="flex min-h-0 flex-1 flex-col justify-center gap-8">
        <img src={illustration} alt="" className="mx-auto min-h-0 w-full max-w-[520px] flex-1 object-contain" />
        <div className="mx-auto w-full max-w-[520px] shrink-0 space-y-5">
          <p className="text-[28px] leading-tight font-medium">Self-hosted MongoDB on your own servers</p>
          <ul className="space-y-3 text-[15px] text-[#c9cfc4]">
            {PROMISES.map((promise) => <li key={promise} className="flex gap-3"><Check />{promise}</li>)}
          </ul>
        </div>
      </div>
    </aside>
    <main className="flex h-dvh flex-col overflow-y-auto px-4 py-8 sm:px-8 lg:px-16">
      <div className="shrink-0 lg:hidden"><Logo className="h-8" /></div>
      <div className="my-auto flex justify-center py-8">
        <div className="w-full max-w-[400px]">
          <Page title={title}>
            {intro && <p className="-mt-4 text-slate-600 dark:text-slate-400">{intro}</p>}
            <div className="space-y-6">{children}</div>
          </Page>
        </div>
      </div>
    </main>
  </div>
);

type PasswordProps = Omit<FieldProps, 'type'>;

/** A password with a button to show it, and a warning when Caps Lock is on. */
export function PasswordField({ label, hint, onValue, ...input }: PasswordProps) {
  const [shown, setShown] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const noticeCaps = (event: KeyboardEvent<HTMLInputElement>) => setCapsLock(event.getModifierState('CapsLock'));
  return (
    <Labeled label={label} hint={capsLock ? <span className="font-medium text-amber-800 dark:text-amber-300">Caps Lock is on</span> : hint}>
      {(ids) => (
        <div className="relative">
          <input
            {...ids} required type={shown ? 'text' : 'password'} className={`${CONTROL} pr-20`}
            autoCapitalize="none" spellCheck={false} onKeyUp={noticeCaps} onKeyDown={noticeCaps}
            onBlur={() => setCapsLock(false)} onChange={(event) => onValue(event.target.value)} {...input}
          />
          <button type="button" aria-pressed={shown} aria-controls={ids.id} onClick={() => setShown(!shown)}
            className="absolute inset-y-1 right-1 cursor-pointer rounded-md px-3 text-sm font-medium text-slate-600 transition-colors duration-150 ease-out hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100">
            {shown ? 'Hide' : 'Show'}
          </button>
        </div>
      )}
    </Labeled>
  );
}

const BUTTON = 'inline-flex min-h-10 items-center justify-center rounded-lg px-4 py-2 text-sm font-medium cursor-pointer transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.98] aria-disabled:opacity-60 disabled:cursor-not-allowed disabled:opacity-60';
export const PRIMARY = `${BUTTON} bg-teal-700 text-white hover:bg-teal-800 dark:bg-teal-400 dark:text-slate-950 dark:hover:bg-teal-300`;
export const SECONDARY = `${BUTTON} border border-slate-300 bg-white hover:bg-slate-100 dark:border-white/15 dark:bg-slate-900 dark:hover:bg-slate-800`;

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  busy?: boolean; secondary?: boolean; wide?: boolean;
  /** Shown while busy, such as "Signing in…", so the wait is explained. */
  busyText?: string;
};

/** A busy button keeps the focus. `useSubmit` ignores clicks while it works. */
export function Button({ busy = false, secondary = false, wide = false, busyText, type = 'button', children, ...rest }: ButtonProps) {
  return (
    <button type={type} aria-disabled={busy || undefined}
      className={`${secondary ? SECONDARY : PRIMARY}${wide ? ' w-full' : ''}`} {...rest}>
      {busy && busyText ? busyText : children}
    </button>
  );
}

/** A quiet action next to a form, such as switching to another way of signing in. */
export const TEXT_BUTTON = 'cursor-pointer rounded text-sm font-medium text-teal-800 underline-offset-4 hover:underline dark:text-teal-300';

export const CONTROL = 'block w-full min-h-10 rounded-lg border border-slate-500 bg-white px-3 py-2 transition-colors duration-150 ease-out hover:border-slate-600 dark:border-slate-500 dark:bg-slate-950 dark:hover:border-slate-400';

/** A label with its control and an optional hint. The control gets the ids that connect them. */
export function Labeled({ label, hint, children }: {
  label: string;
  hint?: ReactNode;
  children: (ids: { id: string; 'aria-describedby': string | undefined }) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="max-w-xl space-y-2">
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
  error: 'border-red-200 bg-red-50 text-red-900 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-100',
  warn: 'border-amber-200 bg-amber-50 text-amber-950 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-100',
  good: 'border-teal-200 bg-teal-50 text-teal-950 dark:border-teal-400/25 dark:bg-teal-400/10 dark:text-teal-100',
  plain: 'border-slate-200 bg-slate-100 text-slate-900 dark:border-white/8 dark:bg-slate-800 dark:text-slate-100',
};
export type Tone = keyof typeof TONES;
const NOTE = 'rounded-lg border px-4 py-3 text-sm break-words';

export const Note = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <div className={`${NOTE} ${TONES[tone]}`}>{children}</div>
);

export const ErrorNote = ({ children }: { children: ReactNode }) =>
  children ? <div role="alert"><Note tone="error">{children}</Note></div> : null;

/** The color of a status light. The word next to it always says the same, so color is never the only sign. */
const LIGHTS: Record<Tone, string> = {
  error: 'bg-red-600 dark:bg-red-500',
  warn: 'bg-amber-500 dark:bg-amber-400',
  good: 'bg-teal-600 dark:bg-teal-400',
  plain: 'bg-slate-400 dark:bg-slate-500',
};

/** A status, shown like the light on a rack: a small dot and a plain word. */
export const Badge = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <span className="inline-flex items-center gap-2 text-sm whitespace-nowrap text-slate-700 dark:text-slate-300">
    <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${LIGHTS[tone]}`} />
    {children}
  </span>
);

/** In apps/web/public/brand. `node scripts/brand.ts` draws them. */
const logoOnDark = '/brand/logo-on-dark.svg';
const logoOnLight = '/brand/logo-on-light.svg';
const illustration = '/brand/sign-in.svg';

/** The dbpilot logo, in the version for the light or dark background of the page. */
export const Logo = ({ className = 'h-7' }: { className?: string }) => (
  <picture>
    <source srcSet={logoOnDark} media="(prefers-color-scheme: dark)" />
    <img src={logoOnLight} alt="dbpilot" className={`w-auto ${className}`} />
  </picture>
);

/** The logo. With `online`, a light says whether this page still reaches the controller. */
export const Wordmark = ({ online }: { online?: boolean }) => (
  <span className="inline-flex items-center gap-3">
    <Logo />
    {online !== undefined && (
      <span title={online ? 'Connected to the controller' : 'No connection to the controller'}
        className={`size-2 rounded-full ${online ? LIGHTS.good : LIGHTS.error}`}>
        <span className="sr-only">{online ? ', connected' : ', no connection'}</span>
      </span>
    )}
  </span>
);

/** A name from the code, like `check-server`, as words: `Check server`. */
const NAMES: Record<string, string> = { mongodb: 'MongoDB', dns: 'DNS', ssh: 'SSH', tls: 'TLS', ca: 'CA' };
export const readable = (key: string): string => {
  const words = key.split(/[-_.]+/).filter(Boolean).map((word) => NAMES[word.toLowerCase()] ?? word).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const Loading = () => <p className="text-slate-600 dark:text-slate-400">Loading…</p>;

/** Every time in the console has this one form, in UTC like the servers and the restore windows. */
export const time = (iso: string): string => `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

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
