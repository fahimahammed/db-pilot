import type { OperationStatus, StepStatus } from '@dbpilot/core';
import { type Operation, request } from '../api.ts';
import { refreshReads, useRead, useSubmit, useUser } from '../data.tsx';
import { Link } from '../router.tsx';
import { databasePath } from './Databases.tsx';
import { Badge, Button, Card, ErrorNote, Loading, Note, Page, readable, time, type Tone } from '../ui.tsx';

const STATUS: Record<OperationStatus, { label: string; tone: Tone; meaning: string }> = {
  planned: { label: 'Planned', tone: 'plain', meaning: 'It has not started yet.' },
  running: { label: 'Running', tone: 'plain', meaning: '' },
  succeeded: { label: 'Succeeded', tone: 'good', meaning: 'Every step was done and checked.' },
  failed: { label: 'Failed', tone: 'error', meaning: 'A step failed and the operation stopped safely. The steps after it did not run.' },
  unknown: { label: 'Unknown', tone: 'warn', meaning: 'dbpilot lost contact during a step, so it does not know if that step finished. It checks the server before it continues.' },
  needs_operator: { label: 'Needs you', tone: 'warn', meaning: 'dbpilot cannot prove that it is safe to continue. It needs a person to look at the server.' },
  cancelled: { label: 'Cancelled', tone: 'plain', meaning: 'It was cancelled before it started.' },
};
const STEP: Record<StepStatus, { label: string; tone: Tone }> = {
  pending: { label: 'Waiting', tone: 'plain' },
  running: { label: 'Running', tone: 'warn' },
  done: { label: 'Done', tone: 'good' },
  failed: { label: 'Failed', tone: 'error' },
};

/** How soon to ask again. Finished operations never change. */
function pollMs(operation: Operation | undefined): number | false {
  const status = operation?.status;
  if (status === 'succeeded' || status === 'cancelled') return false;
  return status === 'running' || status === 'planned' ? 1_000 : 5_000;
}

const NotUpToDate = ({ error, at }: { error: Error | null; at: number }) =>
  error && (
    <ErrorNote>
      {at > 0 && <strong>{`Not up to date. This was the state at ${new Date(at).toLocaleTimeString()}. `}</strong>}
      {error.message}
    </ErrorNote>
  );

export function Operations() {
  const { data, error, isPending, dataUpdatedAt } = useRead<{ operations: Operation[] }>('/api/operations', () => 5_000);
  return (
    <Page title="Operations">
      <NotUpToDate error={error} at={dataUpdatedAt} />
      {isPending && <Loading />}
      {data?.operations.length === 0 && (
        <Card>
          <p className="font-medium">No operations yet</p>
          <p>Every change that dbpilot makes on a server is listed here, step by step. Checking a server changes nothing, so it is not listed.</p>
        </Card>
      )}
      {data && data.operations.length > 0 && (
        <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white dark:divide-white/8 dark:border-white/8 dark:bg-slate-900">
          {data.operations.map(({ id, type, status, clusterId, clusterName, createdAt }) => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 px-6 py-4">
              <div className="min-w-0">
                <h2 className="font-medium break-all">
                  <Link to={`/operations/${encodeURIComponent(id)}`} className="underline-offset-4 hover:underline">{readable(type)}</Link>
                </h2>
                <p className="text-sm break-words text-slate-600 dark:text-slate-400">{`${clusterName ?? clusterId} · ${time(createdAt)}`}</p>
              </div>
              <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}

export function OperationPage({ id }: { id: string }) {
  const { data, error, isPending, dataUpdatedAt } =
    useRead<Operation>(`/api/operations/${encodeURIComponent(id)}`, pollMs);
  return (
    <Page title={data ? readable(data.type) : 'Operation'}>
      <NotUpToDate error={error} at={dataUpdatedAt} />
      {isPending && <Loading />}
      {data && <Details operation={data} />}
      {data && <EventLog id={id} poll={pollMs(data)} />}
    </Page>
  );
}

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(11, 19)} UTC`;

/** FR-41: follow a running operation live. */
function EventLog({ id, poll }: { id: string; poll: number | false }) {
  const { data } = useRead<{ events: { at: number; message: string }[] }>(`/api/operations/${encodeURIComponent(id)}/events`, () => poll);
  if (!data || data.events.length === 0) return null;
  return (
    <Card>
      <h2 className="font-medium">Log</h2>
      <table className="w-full font-mono text-xs leading-5">
        <tbody>
          {data.events.map((e, i) => (
            <tr key={i} className="align-top">
              <td className="w-px pr-6 whitespace-nowrap text-slate-600 dark:text-slate-400">{utc(e.at)}</td>
              <td className="break-all">{e.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

const RESUME: Partial<Record<OperationStatus, string>> = {
  failed: 'Solve the problem first. dbpilot then checks every step again and repeats only what is missing.',
  unknown: 'dbpilot tries again every minute. You can also ask for it now.',
  needs_operator: 'Look at the server first. dbpilot then checks every step again and repeats only what is missing.',
};

function Resume({ operation: { id, status } }: { operation: Operation }) {
  const { role } = useUser();
  const { busy, error, submit } = useSubmit(async () => {
    await request('POST', `/api/operations/${encodeURIComponent(id)}/resume`);
    await refreshReads();
  });
  if (role === 'viewer') return null;
  return (
    <Card>
      <p>{RESUME[status]}</p>
      <ErrorNote>{error}</ErrorNote>
      <Button busy={busy} onClick={() => void submit()}>Continue</Button>
    </Card>
  );
}

function Details({ operation }: { operation: Operation }) {
  const { status, steps, error, type } = operation;
  const isDeleted = status === 'succeeded' && (type === 'delete' || type === 'forget');
  const { label, tone, meaning } = STATUS[status];
  const current = steps.findIndex((step) => step.status !== 'done');
  const currentKey = steps[current]?.key;
  const progress = current === -1 ? 'Finishing' : `Step ${current + 1} of ${steps.length}: ${currentKey ? readable(currentKey) : ''}`;
  return (
    <>
      {readable(type).toLowerCase() !== type && <p className="-mt-4 font-mono text-xs text-slate-600 dark:text-slate-400">{type}</p>}
      <div role="status">
        <Note tone={tone}><strong>{label}.</strong> {status === 'running' ? progress : meaning}</Note>
      </div>
      {status in RESUME && <Resume operation={operation} />}
      {error !== null && (
        <Card>
          <h2 className="font-medium">What happened</h2>
          <p className="font-mono text-sm break-words whitespace-pre-wrap">{error}</p>
        </Card>
      )}
      <Card>
        <h2 className="font-medium">Steps</h2>
        <ol className="-mx-3">
          {steps.map((step, index) => (
            <li key={step.key}
              className={`flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-3 py-2 ${step.status === 'running' ? 'bg-slate-100 dark:bg-slate-800' : ''}`}>
              <span className="w-6 shrink-0 font-mono text-xs text-slate-600 dark:text-slate-400">{String(index + 1).padStart(2, '0')}</span>
              <span className={`min-w-0 flex-1 break-words ${step.status === 'pending' ? 'text-slate-600 dark:text-slate-400' : ''}`}>{readable(step.key)}</span>
              <Badge tone={STEP[step.status].tone}>{STEP[step.status].label}</Badge>
            </li>
          ))}
        </ol>
      </Card>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
        <dt className="text-slate-600 dark:text-slate-400">Database</dt>
        <dd className="break-all">
          {operation.clusterName && !isDeleted
            ? <Link to={databasePath(operation.clusterName)} className="text-teal-800 underline dark:text-teal-300">{operation.clusterName}</Link>
            : (operation.clusterName ?? operation.clusterId)}
        </dd>
        <dt className="text-slate-600 dark:text-slate-400">Asked for by</dt>
        <dd className="break-all">{operation.requestedBy}</dd>
        <dt className="text-slate-600 dark:text-slate-400">Created</dt>
        <dd>{time(operation.createdAt)}</dd>
      </dl>
    </>
  );
}
