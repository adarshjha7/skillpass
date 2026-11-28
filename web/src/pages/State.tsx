import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmt } from '../api';
import { useLive } from '../live';
import { ErrorBox, Status, Timeline, useLoad } from '../ui';

export function Stuck() {
  const { data: cases, reload } = useLoad(() => api<any[]>('workflow/cases?stuck=true'));
  const { data: failed, reload: r2 } = useLoad(() => api<any[]>('notification/messages?status=FAILED').catch(() => []));
  const { data: dead, reload: r3 } = useLoad(() => api<any[]>('verification/admin/webhooks?status=DEAD').catch(() => []));
  const { data: pendingHooks, reload: r4 } = useLoad(() => api<any[]>('verification/admin/webhooks?status=PENDING').catch(() => []));
  useLive(() => true, () => (reload(), r2(), r3(), r4()));
  return (
    <>
      <h2>What is stuck</h2>
      <h3>Overdue or escalated reviews</h3>
      <table>
        <thead><tr><th>Batch</th><th>District</th><th>Stage</th><th>Deadline</th><th>Why</th></tr></thead>
        <tbody>
          {cases?.map((c) => (
            <tr key={c.id}>
              <td><Link to={`/cases/${c.id}`}>{c.title}</Link></td><td>{c.districtId}</td><td>{c.stage}</td><td>{fmt(c.deadline)}</td><td>{c.escalationReason ?? (c.overdue ? 'overdue' : '')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>Messages that could not be delivered</h3>
      <table>
        <tbody>
          {failed?.map((m) => (
            <tr key={m.id}><td>{m.certificateNumber}</td><td>{m.lastError}</td><td><button onClick={() => api(`notification/messages/${m.id}/retry`, { method: 'POST' }).then(r2)}>Retry</button></td></tr>
          ))}
        </tbody>
      </table>
      {failed?.length === 0 && <p className="muted">None.</p>}
      <h3>Partner webhooks waiting / dead</h3>
      <table>
        <tbody>
          {[...(pendingHooks ?? []), ...(dead ?? [])].map((w) => (
            <tr key={w.id}><td>{w.partner}</td><td>{w.number}</td><td>{w.eventType}</td><td><Status value={w.status} /></td><td>{w.attempts} attempts</td><td>{w.lastError}</td><td>next {fmt(w.nextAttemptAt)}</td></tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function Rules() {
  const { data: courses, reload } = useLoad(() => api<any[]>('batch/courses'));
  const [code, setCode] = useState('');
  const { data: versions, reload: rv } = useLoad(() => (code ? api<any[]>(`batch/courses/${code}/rules`) : Promise.resolve([])), [code]);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<unknown>();
  useLive((e) => e.type === 'course.rules.published', () => (reload(), rv()));
  const pick = (c: any) => {
    setCode(c.code);
    setDraft(JSON.stringify(c.currentRule.criteria, null, 2));
  };
  const publish = async () => {
    setError(undefined);
    try {
      await api(`batch/courses/${code}/rules`, { method: 'POST', json: { criteria: JSON.parse(draft), note } });
      setNote('');
      reload();
      rv();
    } catch (e) {
      setError(e instanceof SyntaxError ? new Error('Criteria must be valid JSON') : e);
    }
  };
  return (
    <>
      <h2>Course rules</h2>
      <p className="small">Rules are data. Publishing creates a new version; batches already submitted keep the version they were judged by. Fields: attendancePct, theoryMarks, practicalMarks, theoryPct, practicalPct, totalPct. Operators: &gt;= &gt; &lt;= &lt; ==.</p>
      <div className="row">{courses?.map((c) => <button key={c.code} className={c.code === code ? 'primary' : ''} onClick={() => pick(c)}>{c.name} (v{c.currentRule.version})</button>)}</div>
      {code && (
        <div className="grid2">
          <div className="card">
            <h3>New version</h3>
            <textarea rows={16} className="mono" value={draft} onChange={(e) => setDraft(e.target.value)} />
            <input placeholder="What changed and why" value={note} onChange={(e) => setNote(e.target.value)} />
            <button className="primary" onClick={publish}>Publish new version</button>
            <ErrorBox error={error} />
          </div>
          <div>
            <h3>History</h3>
            {versions?.map((v) => (
              <div key={v.id} className="card small">
                <strong>v{v.version}</strong> by {v.createdByName} at {fmt(v.createdAt)} — {v.note}
                <ul>{v.criteria.map((c: any) => <li key={c.id}>{c.label}: {c.field} {c.op} {c.value}</li>)}</ul>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

export function Policy() {
  const { data: p, reload } = useLoad(() => api<any>('workflow/policy'));
  const [draft, setDraft] = useState<any>();
  const [error, setError] = useState<unknown>();
  const cur = draft ?? p;
  if (!cur) return null;
  const save = async () => {
    try {
      await api('workflow/policy', { method: 'PUT', json: { districtQuorum: cur.districtQuorum, largeBatchThreshold: cur.largeBatchThreshold, slaSeconds: cur.slaSeconds } });
      setDraft(undefined);
      reload();
    } catch (e) {
      setError(e);
    }
  };
  const set = (k: string, v: number) => setDraft({ ...cur, [k]: v });
  const sla = (k: string, v: number) => setDraft({ ...cur, slaSeconds: { ...cur.slaSeconds, [k]: v } });
  return (
    <>
      <h2>Review policy (v{p?.version})</h2>
      <div className="card form">
        <label>Officers needed to agree at district <input type="number" value={cur.districtQuorum} onChange={(e) => set('districtQuorum', +e.target.value)} /></label>
        <label>Batches with at least this many candidates get a quality review <input type="number" value={cur.largeBatchThreshold} onChange={(e) => set('largeBatchThreshold', +e.target.value)} /></label>
        {['DISTRICT', 'QUALITY', 'STATE'].map((k) => (
          <label key={k}>{k} deadline (seconds) <input type="number" value={cur.slaSeconds[k]} onChange={(e) => sla(k, +e.target.value)} /></label>
        ))}
        <button className="primary" onClick={save}>Save as new version</button>
      </div>
      <ErrorBox error={error} />
    </>
  );
}

export function Certificates() {
  const [q, setQ] = useState('');
  const { data, reload } = useLoad(() => api<any[]>(`certificate/certificates?q=${encodeURIComponent(q)}`), [q]);
  const [error, setError] = useState<unknown>();
  useLive((e) => e.type.startsWith('certificate.'), reload);
  const revoke = async (id: string) => {
    const reason = prompt('Reason for cancelling this certificate:');
    if (!reason) return;
    await api(`certificate/certificates/${id}/revoke`, { method: 'POST', json: { reason } }).catch(setError);
    reload();
  };
  return (
    <>
      <h2>Certificates</h2>
      <input placeholder="Search number, name or enrolment" value={q} onChange={(e) => setQ(e.target.value)} />
      <ErrorBox error={error} />
      <table>
        <thead><tr><th>Number</th><th>Name</th><th>Enrolment</th><th>Course</th><th>Issued</th><th>Rule</th><th>Status</th><th /></tr></thead>
        <tbody>
          {data?.map((c) => (
            <tr key={c.id}>
              <td><Link to={`/trace?certificateNumber=${c.number}`}>{c.number}</Link></td><td>{c.candidateName}</td><td>{c.enrolmentNo}</td><td>{c.courseCode}</td><td>{fmt(c.issuedAt)}</td>
              <td>v{c.ruleVersion}{c.overrideReason ? ' + override' : ''}</td>
              <td><Status value={c.status} /></td>
              <td>{c.status === 'VALID' && <button className="danger" onClick={() => revoke(c.id)}>Cancel</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function Corrections() {
  const { data, reload } = useLoad(() => api<any[]>('certificate/corrections'));
  const [error, setError] = useState<unknown>();
  useLive((e) => e.type.startsWith('correction.'), reload);
  const approve = async (id: string) => {
    await api(`certificate/corrections/${id}/approve`, { method: 'POST', json: {} }).catch(setError);
    reload();
  };
  const reject = async (id: string) => {
    const note = prompt('Why is the correction rejected?');
    if (!note) return;
    await api(`certificate/corrections/${id}/reject`, { method: 'POST', json: { note } }).catch(setError);
    reload();
  };
  return (
    <>
      <h2>Correction requests</h2>
      <ErrorBox error={error} />
      <table>
        <thead><tr><th>Certificate</th><th>Current name</th><th>Requested name</th><th>Reason</th><th>Status</th><th /></tr></thead>
        <tbody>
          {data?.map((c) => (
            <tr key={c.id}>
              <td>{c.number}</td><td>{c.currentName}</td><td><strong>{c.requestedName}</strong></td><td>{c.reason}</td><td><Status value={c.status} /></td>
              <td>{c.status === 'PENDING' && (<><button className="primary" onClick={() => approve(c.id)}>Approve</button><button onClick={() => reject(c.id)}>Reject</button></>)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function Partners() {
  const { data, reload } = useLoad(() => api<any[]>('verification/admin/partners'));
  const [form, setForm] = useState({ name: '', webhookUrl: '', ratePerMinute: 20000, burst: 5000 });
  const [created, setCreated] = useState<any>();
  const [error, setError] = useState<unknown>();
  const create = async () => {
    try {
      setCreated(await api('verification/admin/partners', { method: 'POST', json: { ...form, webhookUrl: form.webhookUrl || undefined } }));
      reload();
    } catch (e) {
      setError(e);
    }
  };
  return (
    <>
      <h2>Partner portals</h2>
      <div className="card row">
        <input placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input placeholder="Webhook URL (e.g. http://mock-providers:4010/partners/acme/webhook)" value={form.webhookUrl} onChange={(e) => setForm({ ...form, webhookUrl: e.target.value })} />
        <label>per min <input type="number" value={form.ratePerMinute} onChange={(e) => setForm({ ...form, ratePerMinute: +e.target.value })} /></label>
        <label>burst <input type="number" value={form.burst} onChange={(e) => setForm({ ...form, burst: +e.target.value })} /></label>
        <button onClick={create}>Issue key</button>
      </div>
      {created && <div className="ok">Shown once — API key: <code>{created.apiKey}</code><br />Webhook secret: <code>{created.webhookSecret}</code></div>}
      <ErrorBox error={error} />
      <table>
        <thead><tr><th>Name</th><th>Key prefix</th><th>Limit</th><th>Webhook</th><th>Active</th></tr></thead>
        <tbody>{data?.map((p) => <tr key={p.id}><td>{p.name}</td><td>spk_{p.apiKeyPrefix}_…</td><td>{p.ratePerMinute}/min, burst {p.burst}</td><td className="small">{p.webhookUrl}</td><td>{String(p.active)}</td></tr>)}</tbody>
      </table>
    </>
  );
}

export function Trace() {
  const params = new URLSearchParams(location.search);
  const [kind, setKind] = useState(params.has('certificateNumber') ? 'certificateNumber' : 'batchId');
  const [value, setValue] = useState(params.get('certificateNumber') ?? params.get('batchId') ?? '');
  const [query, setQuery] = useState(value ? `${kind}=${value}` : '');
  const { data, reload, error } = useLoad(() => (query ? api<any[]>(`activity/timeline?${query}`) : Promise.resolve([])), [query]);
  useLive(() => !!query, reload);
  return (
    <>
      <h2>Trace anything end to end</h2>
      <div className="row">
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          {['batchId', 'certificateNumber', 'certificateId', 'messageId', 'traceId', 'correctionId'].map((k) => <option key={k}>{k}</option>)}
        </select>
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="id / number" />
        <button onClick={() => setQuery(`${kind}=${encodeURIComponent(value.trim())}`)}>Trace</button>
      </div>
      {error && <div className="error">{error}</div>}
      <Timeline events={data} />
    </>
  );
}

export function Chaos() {
  const { data, reload } = useLoad(() => api<any>('mocks/control'));
  const set = async (ch: string, patch: object) => {
    await api(`mocks/control/${ch}`, { method: 'POST', json: patch });
    reload();
  };
  if (!data) return null;
  return (
    <>
      <h2>Stand-in providers (chaos panel)</h2>
      <p className="small">WhatsApp and SMS here are fakes that fail, time out and send late receipts on purpose. Stop a whole service with <code>docker compose stop &lt;service&gt;</code>.</p>
      {(['whatsapp', 'sms'] as const).map((ch) => (
        <div className="card" key={ch}>
          <h3>{ch} {data.channels[ch].down ? <Status value="DOWN" /> : <Status value="UP" />}</h3>
          <button onClick={() => set(ch, { down: !data.channels[ch].down })}>{data.channels[ch].down ? 'Bring up' : 'Take down'}</button>
          {(['failRate', 'timeoutRate', 'receiptFailRate'] as const).map((k) => (
            <label key={k}>{k} <input type="number" step="0.05" min="0" max="1" defaultValue={data.channels[ch][k]} onBlur={(e) => set(ch, { [k]: +e.target.value })} /></label>
          ))}
        </div>
      ))}
      <button onClick={() => api('mocks/control/reset', { method: 'POST' }).then(reload)}>Reset to defaults</button>
    </>
  );
}

export function Activity() {
  const { data, reload } = useLoad(() => api<any[]>('activity/events/recent?limit=60'));
  useLive(() => true, reload);
  return (
    <>
      <h2>Live activity</h2>
      <Timeline events={data} />
    </>
  );
}
