import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError, fmt } from './api';

export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | undefined>();
  const reload = useCallback(() => {
    fn().then(
      (d) => {
        setData(d);
        setError(undefined);
      },
      (e) => setError((e as Error).message),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => reload(), [reload]);
  return { data, error, reload };
}

export function Status({ value }: { value?: string | null }) {
  return <span className={`badge b-${(value ?? 'none').toLowerCase()}`}>{value ?? '—'}</span>;
}

export function ErrorBox({ error }: { error?: unknown }) {
  if (!error) return null;
  const e = error as ApiError;
  const rows = (e.details as any)?.errors as Array<{ row: number; column?: string; value?: string; message: string }> | undefined;
  return (
    <div className="error">
      <strong>{e.message ?? String(error)}</strong>
      {rows && (
        <table>
          <thead>
            <tr><th>Row</th><th>Column</th><th>Value</th><th>Problem</th></tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}><td>{r.row}</td><td>{r.column ?? ''}</td><td>{r.value ?? ''}</td><td>{r.message}</td></tr>
            ))}
          </tbody>
        </table>
      )}
      {Array.isArray(e.details) && <ul>{(e.details as any[]).map((d, i) => <li key={i}>{d.path}: {d.message}</li>)}</ul>}
    </div>
  );
}

export function Timeline({ events }: { events?: any[] }) {
  if (!events?.length) return <p className="muted">No events yet.</p>;
  return (
    <table className="timeline">
      <thead>
        <tr><th>When</th><th>Event</th><th>Service</th><th>Who</th><th>Details</th></tr>
      </thead>
      <tbody>
        {events.map((e) => (
          <tr key={e.eventId}>
            <td>{fmt(e.occurredAt)}</td>
            <td><code>{e.type}</code></td>
            <td>{e.source}</td>
            <td>{e.actorName ?? 'system'}{e.onBehalfOf ? ' (hand-over)' : ''}</td>
            <td className="small">{summary(e)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function summary(e: any): ReactNode {
  const d = e.payload?.data ?? {};
  switch (e.type) {
    case 'batch.submitted': return `revision ${d.revision}, ${d.summary?.qualified}/${d.summary?.total} qualify under rule v${d.ruleVersion?.version}`;
    case 'review.vote.recorded': return `${d.decision} at ${d.stage}${d.reason ? ` — “${d.reason}”` : ''} (rule v${d.ruleVersion})`;
    case 'review.stage.advanced': return `${d.from} → ${d.to}`;
    case 'review.reassigned': return `${d.reason}`;
    case 'review.escalated': return d.reason;
    case 'batch.returned':
    case 'batch.rejected': return d.reason;
    case 'batch.approved': return `${d.candidates?.length} to certify`;
    case 'certificate.issued': return `${d.certificate?.number} (${d.reason})`;
    case 'certificate.revoked': return `${d.certificate?.number}: ${d.reason}`;
    case 'certificate.replaced': return `${d.certificate?.number} → ${d.certificate?.replacedByNumber}`;
    case 'notification.sent':
    case 'notification.delivered': return `${d.certificateNumber} via ${d.channel}`;
    case 'notification.fallback': return `${d.certificateNumber}: ${d.reason}`;
    case 'batch.certified': return `${d.issued} issued, ${d.skipped} skipped`;
    default: return e.aggregateType + ' ' + String(e.aggregateId).slice(0, 8);
  }
}
