import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, fmt } from '../api';
import { useLive } from '../live';
import { ErrorBox, Status, Timeline, useLoad } from '../ui';

const SAMPLE = `enrolment_no,name,phone,attendance_pct,theory_marks,practical_marks
NSM-100001,Ravi Kumar,9876500001,82,65,70
NSM-100002,Asha Patil,9876500002,60,72,80
NSM-100003,Imran Shaikh,9876500003,90,38,75
`;

export function CentreBatches() {
  const { data: batches, reload } = useLoad(() => api<any[]>('batch/batches'));
  const { data: courses } = useLoad(() => api<any[]>('batch/courses'));
  const [form, setForm] = useState({ title: '', courseCode: '' });
  const [error, setError] = useState<unknown>();
  useLive((e) => !!e.refs.batchId, reload);
  const create = async () => {
    try {
      await api('batch/batches', { method: 'POST', json: { ...form, courseCode: form.courseCode || courses?.[0]?.code } });
      setForm({ title: '', courseCode: '' });
      reload();
    } catch (e) {
      setError(e);
    }
  };
  return (
    <>
      <h2>My batches</h2>
      <div className="card row">
        <input placeholder="Batch title, e.g. Electrician Jan 2026" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
        <select value={form.courseCode} onChange={(e) => setForm({ ...form, courseCode: e.target.value })}>
          {courses?.map((c) => <option key={c.code} value={c.code}>{c.name} (rules v{c.currentRule.version})</option>)}
        </select>
        <button onClick={create}>Create batch</button>
      </div>
      <ErrorBox error={error} />
      <table>
        <thead><tr><th>Batch</th><th>Course</th><th>Candidates</th><th>Status</th><th>Stage</th><th>Updated</th></tr></thead>
        <tbody>
          {batches?.map((b) => (
            <tr key={b.id}>
              <td><Link to={`/batches/${b.id}`}>{b.title}</Link></td>
              <td>{b.courseCode}</td>
              <td>{b.candidateCount}</td>
              <td><Status value={b.status} /></td>
              <td>{b.stage ?? ''}</td>
              <td>{fmt(b.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function BatchDetail() {
  const { id } = useParams();
  const { data: b, reload } = useLoad(() => api<any>(`batch/batches/${id}`), [id]);
  const { data: preview, reload: reloadPreview } = useLoad(() => api<any>(`batch/batches/${id}/evaluation`), [id]);
  const { data: timeline, reload: reloadTimeline } = useLoad(() => api<any[]>(`activity/timeline?batchId=${id}`), [id]);
  const { data: issuance, reload: reloadIssuance } = useLoad(() => api<any>(`certificate/issuance/${id}`).catch(() => null), [id]);
  const [error, setError] = useState<unknown>();
  const [msg, setMsg] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const all = () => (reload(), reloadPreview(), reloadTimeline(), reloadIssuance());
  useLive((e) => e.refs.batchId === id, all);

  if (!b) return <p>Loading…</p>;
  const editable = ['DRAFT', 'RETURNED'].includes(b.status);
  const upload = async (mode: 'append' | 'replace') => {
    if (!file) return;
    setError(undefined);
    const fd = new FormData();
    fd.append('file', file);
    try {
      const r = await api(`batch/batches/${id}/candidates/upload?mode=${mode}`, { method: 'POST', body: fd });
      setMsg(`${r.inserted} candidates saved.`);
      all();
    } catch (e) {
      setError(e);
    }
  };
  const submit = async () => {
    try {
      const r = await api(`batch/batches/${id}/submit`, { method: 'POST' });
      setMsg(`Submitted: ${r.summary.qualified}/${r.summary.total} qualify under rule version ${r.ruleVersion}.`);
      all();
    } catch (e) {
      setError(e);
    }
  };
  const remove = async (cid: string) => {
    await api(`batch/batches/${id}/candidates/${cid}`, { method: 'DELETE' }).catch(setError);
    all();
  };
  const evalById = new Map<string, any>((preview?.results ?? []).map((r: any) => [r.candidate.id, r]));
  return (
    <>
      <h2>{b.title} <Status value={b.status} /> {b.stage && <span className="muted">at {b.stage} review</span>}</h2>
      <p>{b.course.name} · revision {b.revision} · {b.submittedRuleVersion ? `judged under rule v${b.submittedRuleVersion}` : `current rule v${preview?.rule.version}`}</p>
      {b.status === 'RETURNED' && <div className="warn">Sent back: “{b.lastReason}”. Fix the candidates and submit again.</div>}
      {b.status === 'REJECTED' && <div className="error">Rejected: “{b.lastReason}”</div>}
      {issuance?.batch && <div className="card">Certificates: {issuance.jobs.DONE ?? 0} issued, {issuance.jobs.PENDING ?? 0} pending, {issuance.jobs.SKIPPED ?? 0} skipped — {issuance.batch.status}</div>}
      {editable && (
        <div className="card">
          <h3>Upload candidates (.csv or .xlsx)</h3>
          <p className="small">Columns: enrolment_no, name, phone, attendance_pct, theory_marks, practical_marks. <a href={`data:text/csv;charset=utf-8,${encodeURIComponent(SAMPLE)}`} download="candidates-template.csv">Download template</a>. If any row is wrong, nothing is saved and every problem is listed.</p>
          <input type="file" accept=".csv,.xlsx" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <button onClick={() => upload('append')}>Add rows</button>
          <button onClick={() => upload('replace')}>Replace all</button>
          <button className="primary" onClick={submit} disabled={!b.candidates.length}>Send for approval</button>
        </div>
      )}
      {msg && <div className="ok">{msg}</div>}
      <ErrorBox error={error} />
      <h3>Candidates — who qualifies and why</h3>
      <table>
        <thead><tr><th>#</th><th>Enrolment</th><th>Name</th><th>Phone</th><th>Att. %</th><th>Theory</th><th>Practical</th><th>Result</th><th>Why</th>{editable && <th />}</tr></thead>
        <tbody>
          {b.candidates.map((c: any) => {
            const ev = c.evaluation ?? evalById.get(c.id);
            const qualified = ev?.qualified;
            const reasons = c.evaluation ? c.evaluation.results.filter((r: any) => !r.passed).map((r: any) => r.message) : ev?.reasons ?? [];
            return (
              <tr key={c.id}>
                <td>{c.sourceRow}</td><td>{c.enrolmentNo}</td><td>{c.name}</td><td>{c.phone}</td><td>{c.attendancePct}</td><td>{c.theoryMarks ?? ''}</td><td>{c.practicalMarks ?? ''}</td>
                <td>{qualified === undefined ? '' : qualified ? <Status value="QUALIFIES" /> : <Status value="NOT_QUALIFIED" />}</td>
                <td className="small">{reasons.join('; ')}</td>
                {editable && <td><button className="link" onClick={() => remove(c.id)}>remove</button></td>}
              </tr>
            );
          })}
        </tbody>
      </table>
      <h3>Where it has got to</h3>
      <Timeline events={timeline} />
    </>
  );
}
