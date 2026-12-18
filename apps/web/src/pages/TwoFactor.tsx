import qrcode from 'qrcode-generator';
import { useEffect, useState } from 'react';
import { request } from '../api.ts';
import { refreshState, useSubmit } from '../data.tsx';
import { useShowOnce } from '../one-time.tsx';
import { Button, CONTROL, ErrorNote, Field, Loading, Narrow, TEXT_BUTTON } from '../ui.tsx';

export function Enroll() {
  const showOnce = useShowOnce();
  const [code, setCode] = useState('');
  const [secret, setSecret] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  // Every request makes a new secret, so it is asked for once, and kept only by this component.
  const load = useSubmit(async () => setSecret(await request('POST', '/api/2fa/enroll')));
  useEffect(() => {
    void load.submit();
  }, []);
  const { busy, error, submit } = useSubmit(async () => {
    const { backupCodes } = await request<{ backupCodes: string[] }>('POST', '/api/2fa/confirm', { code });
    showOnce({
      title: 'Store your backup codes',
      text: 'Each code works once, in place of your authenticator app. Keep them in your password manager.',
      secrets: backupCodes,
    });
  });
  return (
    <Narrow title="Set up 2FA" intro="Everyone who uses dbpilot signs in with a second step">
      <p>Scan this code with an authenticator app, such as 1Password, Google Authenticator or Authy.</p>
      {load.busy && <Loading />}
      <ErrorNote>{load.error}</ErrorNote>
      {load.error && <Button onClick={() => void load.submit()}>Try again</Button>}
      {secret && (
        <>
          <QrCode text={secret.otpauthUrl} />
          <p className="text-sm">
            Or type this key into the app:{' '}
            <code data-testid="totp-secret" className="font-mono break-all">{secret.secret}</code>
          </p>
          <form className="space-y-5" onSubmit={submit}>
            <Field label="6-digit code" value={code} onValue={setCode} inputMode="numeric"
              autoComplete="one-time-code" className={`${CONTROL} font-mono text-lg tracking-[0.2em]`}
              hint="The code that the app shows now. If you opened this page twice, scan the newest QR code" />
            <ErrorNote>{error}</ErrorNote>
            <Button type="submit" busy={busy} busyText="Checking…" wide>Turn on 2FA</Button>
          </form>
        </>
      )}
    </Narrow>
  );
}

/** Drawn here, so the secret is not sent to any QR service. Always dark on white for cameras. */
function QrCode({ text }: { text: string }) {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  const size = code.getModuleCount();
  const cells = Array.from({ length: size }, (_, row) => row).flatMap((row) =>
    Array.from({ length: size }, (_, column) => (code.isDark(row, column) ? `M${column} ${row}h1v1h-1z` : '')));
  return (
    <svg role="img" aria-label="QR code" viewBox={`-4 -4 ${size + 8} ${size + 8}`}
      shapeRendering="crispEdges" className="mx-auto w-56 rounded-lg bg-white">
      <path d={cells.join('')} fill="#000" />
    </svg>
  );
}

export function Verify({ onRestart }: { onRestart(): void }) {
  const [code, setCode] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/session/2fa', { code });
    await refreshState();
  });
  return (
    <Narrow title="Enter your 2FA code" intro="The second step of signing in">
      <form className="space-y-5" onSubmit={submit}>
        <Field label="Code" value={code} onValue={setCode} autoComplete="one-time-code"
          className={`${CONTROL} font-mono text-lg tracking-[0.2em]`}
          hint="The 6 digits from your authenticator app, or one of your backup codes" />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy} busyText="Checking…" wide>Continue</Button>
      </form>
      <p className="border-t border-slate-200 pt-6 text-sm dark:border-white/8">
        <button type="button" className={TEXT_BUTTON} onClick={onRestart}>Sign in with another account</button>
      </p>
    </Narrow>
  );
}
