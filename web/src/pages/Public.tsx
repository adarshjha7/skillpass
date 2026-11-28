import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, fmt } from '../api';
import { ErrorBox, Status, useLoad } from '../ui';

export function VerifyForm() {
  const nav = useNavigate();
  const [n, setN] = useState('');
  return (
    <div className="narrow">
      <h2>Check a certificate</h2>
      <p>Enter the certificate number printed on the certificate, or scan its QR code. No account needed.</p>
      <form onSubmit={(e) => (e.preventDefault(), nav(`/v/${n.trim().toUpperCase()}`))}>
        <input placeholder="SP-2026-XXXXXXXX" value={n} onChange={(e) => setN(e.target.value)} />
        <button className="primary">Check</button>
      </form>
    </div>
  );
}

/** QR target. Subscribes to status changes so a cancellation shows up without refreshing. */
export function VerifyResult() {
  const { number } = useParams();
  const [sp] = useSearchParams();
  const code = sp.get('c');
  const { data, error, reload } = useLoad(() => api<any>(`verification/public/certificates/${number}${code ? `?code=${code}` : ''}`), [number, code]);
  useEffect(() => {
    const es = new EventSource(`/api/activity/public/stream/certificates/${number}`);
    es.addEventListener('status', () => (reload(), setTimeout(reload, 1500)));
    return () => es.close();
  }, [number, reload]);
  if (error) return <div className="narrow error">{error}</div>;
  if (!data) return <p>Checking…</p>;
  return (
    <div className="narrow">
      <div className={`verdict ${data.valid ? 'good' : 'bad'}`}>
        <h1>{data.valid ? '✔ Genuine' : data.result === 'NOT_FOUND' ? '✖ Not found' : '✖ Not valid'}</h1>
        <p>{data.message}</p>
      </div>
      {data.result !== 'NOT_FOUND' && (
        <table>
          <tbody>
            <tr><th>Certificate</th><td>{data.number} <Status value={data.result} /></td></tr>
            <tr><th>Name</th><td>{data.candidateName} {data.holderVerified ? '(checked against the printed code)' : ''}</td></tr>
            <tr><th>Course</th><td>{data.courseName}</td></tr>
            <tr><th>Centre</th><td>{data.centreName}</td></tr>
            <tr><th>Issued</th><td>{fmt(data.issuedAt)}</td></tr>
            {data.replacedBy && <tr><th>Replaced by</th><td><a href={`/v/${data.replacedBy}`}>{data.replacedBy}</a></td></tr>}
          </tbody>
        </table>
      )}
      <p className="small muted">Checked {fmt(data.checkedAt)}. This page updates by itself if the status changes.</p>
    </div>
  );
}

export function CandidateCertificate() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const t = sp.get('t') ?? '';
  const { data, error, reload } = useLoad(() => api<any>(`certificate/candidate/certificates/${id}?t=${encodeURIComponent(t)}`), [id, t]);
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<unknown>();
  const [ok, setOk] = useState('');
  useEffect(() => {
    if (!data?.number) return;
    const es = new EventSource(`/api/activity/public/stream/certificates/${data.number}`);
    es.addEventListener('status', () => (reload(), setTimeout(reload, 1500)));
    return () => es.close();
  }, [data?.number, reload]);
  if (error) return <div className="narrow error">{error}</div>;
  if (!data) return <p>Loading…</p>;
  const request = async () => {
    setErr(undefined);
    try {
      await api(`certificate/candidate/certificates/${id}/corrections?t=${encodeURIComponent(t)}`, { method: 'POST', json: { requestedName: name, reason } });
      setOk('Your request was sent to the state office. You will receive the corrected certificate on your phone once approved.');
      reload();
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <div className="narrow">
      <h2>Your certificate <Status value={data.status} /></h2>
      <table>
        <tbody>
          <tr><th>Number</th><td>{data.number}</td></tr>
          <tr><th>Name</th><td>{data.candidateName}</td></tr>
          <tr><th>Enrolment</th><td>{data.enrolmentNo}</td></tr>
          <tr><th>Course</th><td>{data.courseName}</td></tr>
          <tr><th>Centre</th><td>{data.centreName}</td></tr>
          <tr><th>Issued</th><td>{fmt(data.issuedAt)}</td></tr>
        </tbody>
      </table>
      {data.replacedBy && <div className="warn">This certificate was replaced by <a href={data.replacedBy.link}>{data.replacedBy.number}</a>.</div>}
      <p><a className="button primary" href={data.pdfLink} target="_blank" rel="noreferrer">Download PDF</a> <a href={data.verifyUrl}>Public verification page</a></p>
      <h3>Is something wrong with your name?</h3>
      {data.corrections.map((c: any) => <div key={c.id} className="card small">Requested “{c.requestedName}” — <Status value={c.status} /> {c.decisionNote ?? ''}</div>)}
      {data.status === 'VALID' && !data.corrections.some((c: any) => c.status === 'PENDING') && (
        <div className="card">
          <input placeholder="Correct name" value={name} onChange={(e) => setName(e.target.value)} />
          <input placeholder="What is wrong?" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button onClick={request}>Ask for a correction</button>
        </div>
      )}
      {ok && <div className="ok">{ok}</div>}
      <ErrorBox error={err} />
    </div>
  );
}
