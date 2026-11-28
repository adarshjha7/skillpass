import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, fmt, session } from '../api';
import { useLive } from '../live';
import { ErrorBox, Status, Timeline, useLoad } from '../ui';

export function Queue() {
  const { data, reload, error } = useLoad(() => api<any[]>('workflow/queue'));
  useLive((e) => e.type.startsWith('review.') || e.type.startsWith('batch.') || e.type.startsWith('delegation.'), reload);
  return (
    <>
      <h2>Waiting for me</h2>
      {error && <div className="error">{error}</div>}
      <table>
        <thead><tr><th>Batch</th><th>Centre</th><th>Course</th><th>Candidates</th><th>Stage</th><th>Deadline</th><th /></tr></thead>
        <tbody>
          {data?.map((c) => (
            <tr key={c.id} className={c.deadline && new Date(c.deadline) < new Date() ? 'overdue' : ''}>
              <td><Link to={`/cases/${c.id}`}>{c.title}</Link></td>
              <td>{c.centreName}</td>
              <td>{c.courseName}</td>
              <td>{c.qualifiedCount}/{c.candidateCount}</td>
              <td>{c.stage}</td>
              <td>{fmt(c.deadline)} {c.escalated && <Status value="ESCALATED" />}</td>
              <td>{c.viaHandover ? `on behalf of ${c.onBehalfOf}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data?.length === 0 && <p className="muted">Nothing waiting.</p>}
    </>
  );
}

export function CaseDetail() {
  const { id } = useParams();
  const me = session.user!;
  const { data: c, reload } = useLoad(() => api<any>(`workflow/cases/${id}`), [id]);
  const { data: batch, reload: reloadBatch } = useLoad(() => (c ? api<any>(`batch/batches/${c.batchId}`) : Promise.resolve(undefined)), [c?.batchId]);
  const { data: timeline, reload: reloadTimeline } = useLoad(() => (c ? api<any[]>(`activity/timeline?batchId=${c.batchId}`) : Promise.resolve([])), [c?.batchId]);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<unknown>();
  useLive((e) => e.refs.caseId === id || (!!c && e.refs.batchId === c.batchId), () => (reload(), reloadBatch(), reloadTimeline()));
  if (!c) return <p>Loading…</p>;

  const decide = async (decision: string) => {
    setError(undefined);
    try {
      await api(`workflow/cases/${id}/decisions`, { method: 'POST', json: { decision, reason: reason || undefined } });
      setReason('');
      reload();
    } catch (e) {
      setError(e);
    }
  };
  const override = async (candidateId: string) => {
    const r = prompt('Reason for certifying this candidate despite not meeting the rules (recorded permanently):');
    if (!r) return;
    await api(`workflow/cases/${id}/overrides`, { method: 'POST', json: { candidateId, reason: r } }).catch(setError);
    reload();
  };
  const active = ['DISTRICT', 'QUALITY', 'STATE'].includes(c.stage);
  const evalBy = new Map<string, any>((batch?.candidates ?? []).map((x: any) => [x.id, x.evaluation]));
  return (
    <>
      <h2>{c.title} <Status value={c.stage} /> {c.escalated && <Status value="ESCALATED" />}</h2>
      <p>{c.centreName} · {c.courseName} · revision {c.revision} · judged under <strong>rule v{c.ruleVersion}</strong> · quorum {c.quorum} · deadline {fmt(c.deadline)}</p>
      {c.escalationReason && <div className="warn">Escalated: {c.escalationReason}</div>}
      <div className="grid2">
        <div>
          <h3>Reviewers</h3>
          <ul>{c.assignments.map((a: any) => <li key={a.id}>{a.officerName} — {a.status}{a.delegationId ? ' (via hand-over)' : ''}</li>)}</ul>
        </div>
        <div>
          <h3>Decisions</h3>
          <ul>{c.votes.map((v: any) => <li key={v.id}>{v.stage}: <strong>{v.decision}</strong> by {v.actorName}{v.onBehalfOf ? ' (hand-over)' : ''} at {fmt(v.createdAt)} under rule v{v.ruleVersion}{v.reason ? ` — “${v.reason}”` : ''}</li>)}</ul>
        </div>
      </div>
      {active && me.role !== 'CENTRE' && (
        <div className="card">
          <textarea placeholder="Reason (required to reject or send back)" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button className="primary" onClick={() => decide('APPROVE')}>Approve</button>
          <button onClick={() => decide('RETURN')}>Send back to centre</button>
          <button className="danger" onClick={() => decide('REJECT')}>Reject</button>
        </div>
      )}
      <ErrorBox error={error} />
      <h3>Candidates</h3>
      <table>
        <thead><tr><th>Enrolment</th><th>Name</th><th>Att. %</th><th>Theory</th><th>Practical</th><th>Result</th><th>Why</th><th>Override</th></tr></thead>
        <tbody>
          {c.candidates.map((x: any) => {
            const o = c.overrides.find((o: any) => o.candidateId === x.candidateId);
            return (
              <tr key={x.candidateId}>
                <td>{x.enrolmentNo}</td><td>{x.name}</td><td>{x.attendancePct}</td><td>{x.theoryMarks ?? ''}</td><td>{x.practicalMarks ?? ''}</td>
                <td>{x.qualified ? <Status value="QUALIFIES" /> : <Status value="NOT_QUALIFIED" />}</td>
                <td className="small">{x.reasons.join('; ') || (evalBy.get(x.candidateId) ? '' : '')}</td>
                <td className="small">{o ? `by ${o.actorName}: “${o.reason}”` : !x.qualified && active && me.role === 'STATE' ? <button className="link" onClick={() => override(x.candidateId)}>override…</button> : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <h3>Full trace</h3>
      <Timeline events={timeline} />
    </>
  );
}

export function Handover() {
  const me = session.user!;
  const { data: officers, reload } = useLoad(() => api<any[]>('workflow/officers'));
  const { data: delegations, reload: reloadD } = useLoad(() => api<any[]>('workflow/delegations'));
  const [to, setTo] = useState('');
  const [days, setDays] = useState(7);
  const [error, setError] = useState<unknown>();
  const [msg, setMsg] = useState('');
  useLive((e) => e.type.startsWith('delegation.') || e.type === 'review.reassigned', () => (reload(), reloadD()));
  const start = async () => {
    try {
      const r = await api('workflow/delegations', { method: 'POST', json: { toOfficerId: to, endsAt: new Date(Date.now() + days * 86400_000).toISOString(), reason: 'Leave' } });
      setMsg(`Handed over. ${r.moved} batch(es) moved.`);
      reload();
      reloadD();
    } catch (e) {
      setError(e);
    }
  };
  const end = async (id: string) => {
    await api(`workflow/delegations/${id}/end`, { method: 'POST' }).catch(setError);
    reloadD();
    reload();
  };
  const colleagues = officers?.filter((o) => o.userId !== me.id) ?? [];
  return (
    <>
      <h2>Hand over my queue</h2>
      <div className="card row">
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Choose colleague…</option>
          {colleagues.map((o) => <option key={o.userId} value={o.userId} disabled={o.onLeave}>{o.name} ({o.activeAssignments} waiting){o.onLeave ? ' — on leave' : ''}</option>)}
        </select>
        <label>for <input type="number" min={1} max={90} value={days} onChange={(e) => setDays(Number(e.target.value))} /> days</label>
        <button onClick={start} disabled={!to}>Hand over</button>
      </div>
      {msg && <div className="ok">{msg}</div>}
      <ErrorBox error={error} />
      <h3>Hand-overs</h3>
      <table>
        <thead><tr><th>From</th><th>To</th><th>Until</th><th>Status</th><th /></tr></thead>
        <tbody>
          {delegations?.map((d) => (
            <tr key={d.id}>
              <td>{officers?.find((o) => o.userId === d.fromOfficerId)?.name ?? d.fromOfficerId}</td>
              <td>{officers?.find((o) => o.userId === d.toOfficerId)?.name ?? d.toOfficerId}</td>
              <td>{fmt(d.endsAt)}</td>
              <td>{d.active ? <Status value="ACTIVE" /> : <Status value="ENDED" />}</td>
              <td>{d.active && d.fromOfficerId === me.id && <button onClick={() => end(d.id)}>I'm back — end it</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
