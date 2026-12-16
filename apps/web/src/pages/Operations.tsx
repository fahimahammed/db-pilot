import type { OperationStatus, StepStatus } from '@dbpilot/core';
import type { Operation } from '../api.ts';
import { useRead } from '../data.tsx';
import { Link } from '../router.tsx';
import { Badge, Card, ErrorNote, Loading, Note, Page, time, type Tone } from '../ui.tsx';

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
      {data?.operations.map(({ id, type, status, clusterId, createdAt }) => (
        <Card key={id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold break-all">
              <Link to={`/operations/${encodeURIComponent(id)}`} className="text-teal-800 underline dark:text-teal-300">{type}</Link>
            </h2>
            <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>
          </div>
          <p className="text-sm break-words">{`${clusterId}, ${time(createdAt)}`}</p>
        </Card>
      ))}
    </Page>
  );
}

export function OperationPage({ id }: { id: string }) {
  const { data, error, isPending, dataUpdatedAt } =
    useRead<Operation>(`/api/operations/${encodeURIComponent(id)}`, pollMs);
  return (
    <Page title={data?.type ?? 'Operation'}>
      <NotUpToDate error={error} at={dataUpdatedAt} />
      {isPending && <Loading />}
      {data && <Details operation={data} />}
    </Page>
  );
}

function Details({ operation }: { operation: Operation }) {
  const { status, steps, error } = operation;
  const { label, tone, meaning } = STATUS[status];
  const current = steps.findIndex((step) => step.status !== 'done');
  const progress = current === -1 ? 'Finishing' : `Step ${current + 1} of ${steps.length}: ${steps[current]?.key}`;
  return (
    <>
      <div role="status">
        <Note tone={tone}><strong>{label}.</strong> {status === 'running' ? progress : meaning}</Note>
      </div>
      {error !== null && (
        <Card>
          <h2 className="font-semibold">What happened</h2>
          <p className="font-mono text-sm break-words whitespace-pre-wrap">{error}</p>
        </Card>
      )}
      <Card>
        <h2 className="font-semibold">Steps</h2>
        <ol className="space-y-2">
          {steps.map((step, index) => (
            <li key={step.key} className="flex flex-wrap items-center justify-between gap-2">
              <span className="break-all">{`${index + 1}. ${step.key}`}</span>
              <Badge tone={STEP[step.status].tone}>{STEP[step.status].label}</Badge>
            </li>
          ))}
        </ol>
      </Card>
      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
        <dt className="font-medium">Cluster</dt>
        <dd className="break-all">{operation.clusterId}</dd>
        <dt className="font-medium">Asked for by</dt>
        <dd className="break-all">{operation.requestedBy}</dd>
        <dt className="font-medium">Created</dt>
        <dd>{time(operation.createdAt)}</dd>
      </dl>
    </>
  );
}
