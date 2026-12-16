import { useQuery } from '@tanstack/react-query';
import qrcode from 'qrcode-generator';
import { useState } from 'react';
import { request } from '../api.ts';
import { refreshState, useSubmit } from '../data.tsx';
import { Button, ErrorNote, Field, KeepSafe, Loading } from '../ui.tsx';
import { Narrow } from './SignIn.tsx';

export function Enroll({ onCodes }: { onCodes(codes: string[]): void }) {
  const [code, setCode] = useState('');
  // Every request makes a new secret, so ask once and do not ask again by itself.
  const secret = useQuery({
    queryKey: ['enroll'],
    queryFn: () => request<{ secret: string; otpauthUrl: string }>('POST', '/api/2fa/enroll'),
    staleTime: Infinity,
    gcTime: 0,
  });
  const { busy, error, submit } = useSubmit(async () => {
    const { backupCodes } = await request<{ backupCodes: string[] }>('POST', '/api/2fa/confirm', { code });
    onCodes(backupCodes);
  });
  return (
    <Narrow title="Set up 2FA">
      <p>Everyone who uses dbpilot needs a second step to sign in. Scan this with your authenticator app.</p>
      {secret.isPending && <Loading />}
      <ErrorNote>{secret.error?.message}</ErrorNote>
      {secret.data && (
        <>
          <QrCode text={secret.data.otpauthUrl} />
          <p className="text-sm">
            Or type this key into the app:{' '}
            <code data-testid="totp-secret" className="font-mono break-all">{secret.data.secret}</code>
          </p>
          <form className="space-y-4" onSubmit={submit}>
            <Field label="6-digit code" value={code} onValue={setCode} inputMode="numeric"
              autoComplete="one-time-code" hint="The code that the app shows now" />
            <ErrorNote>{error}</ErrorNote>
            <Button type="submit" busy={busy}>Turn on 2FA</Button>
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

export const BackupCodes = ({ codes, onStored }: { codes: string[]; onStored(): void }) => (
  <Narrow title="Store your backup codes">
    <p>
      Each code works once, in place of your authenticator app. <strong>They are shown only now.</strong>{' '}
      Keep them in your password manager.
    </p>
    <KeepSafe secrets={codes} onStored={onStored} />
  </Narrow>
);

export function Verify({ onRestart }: { onRestart(): void }) {
  const [code, setCode] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', '/api/session/2fa', { code });
    await refreshState();
  });
  return (
    <Narrow title="Enter your 2FA code">
      <form className="space-y-4" onSubmit={submit}>
        <Field label="Code" value={code} onValue={setCode} autoComplete="one-time-code"
          hint="From your authenticator app, or one of your backup codes" />
        <ErrorNote>{error}</ErrorNote>
        <Button type="submit" busy={busy}>Continue</Button>
      </form>
      <Button secondary onClick={onRestart}>Sign in with another account</Button>
    </Narrow>
  );
}
