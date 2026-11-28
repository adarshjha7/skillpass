import { execSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const GATEWAY = process.env.GATEWAY_URL ?? `http://localhost:${process.env.WEB_PORT ?? 8080}`;
export const CERTIFICATE = process.env.CERTIFICATE_URL ?? 'http://localhost:4004';
export const VERIFICATION = process.env.VERIFICATION_URL ?? 'http://localhost:4006';
export const MOCKS = process.env.MOCKS_URL ?? 'http://localhost:4010';
/** how the verification worker (inside Docker) reaches the mock partner portal */
export const MOCKS_INTERNAL = process.env.MOCKS_INTERNAL_URL ?? 'http://mock-providers:4010';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export async function http<T = any>(url: string, init: { method?: string; token?: string; json?: unknown; headers?: Record<string, string>; body?: BodyInit; timeoutMs?: number } = {}): Promise<Res<T>> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  let body = init.body;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  const res = await fetch(url, { method: init.method ?? (body ? 'POST' : 'GET'), headers, body, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000) });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    /* text */
  }
  return { status: res.status, body: parsed as T, headers: res.headers };
}

/** Call a service through the gateway: api('batch', '/batches', ...) */
export const api = <T = any>(service: string, path: string, init: Parameters<typeof http>[1] = {}) => http<T>(`${GATEWAY}/api/${service}${path}`, init);

const tokens = new Map<string, { token: string; user: any }>();
export async function login(username: string) {
  const hit = tokens.get(username);
  if (hit) return hit;
  const r = await api('identity', '/auth/login', { json: { username, password: 'password' } });
  if (r.status !== 200) throw new Error(`login ${username} failed: ${r.status} ${JSON.stringify(r.body)}`);
  tokens.set(username, r.body);
  return r.body as { token: string; user: any };
}
export const tokenOf = async (u: string) => (await login(u)).token;

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 60_000, everyMs = 500): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(everyMs);
  }
  throw new Error(`Timed out waiting for: ${what}${last ? ` (last error: ${(last as Error).message})` : ''}`);
}

export function docker(args: string) {
  return execSync(`docker compose ${args}`, { cwd: REPO_ROOT, stdio: 'pipe', timeout: 120_000 }).toString();
}

export async function waitHealthy(url: string, timeoutMs = 90_000) {
  await waitFor(`${url} healthy`, async () => (await http(url).catch(() => ({ status: 0 }))).status === 200, timeoutMs, 1000);
}

// ---------------------------------------------------------------- domain helpers

const runId = Date.now().toString(36).toUpperCase().slice(-5);
let seq = 0;
export interface CandidateRow {
  enrolmentNo: string;
  name: string;
  phone: string;
  attendancePct: number;
  theoryMarks: number;
  practicalMarks: number | null;
}
const FIRST = ['Ravi', 'Asha', 'Imran', 'Pooja', 'Suresh', 'Meena', 'Arjun', 'Kavya', 'Rahul', 'Sneha', 'Vikas', 'Neha'];
const LAST = ['Patil', 'Kulkarni', 'Shaikh', 'Joshi', 'More', 'Pawar', 'Jadhav', 'Deshmukh', 'Kale', 'Gaikwad'];

/** `fail` = indexes of candidates that should miss the attendance rule */
export function candidates(n: number, opts: { fail?: number[]; practical?: number | false } = {}): CandidateRow[] {
  return Array.from({ length: n }, (_, i) => {
    seq++;
    return {
      enrolmentNo: `T${runId}-${String(seq).padStart(5, '0')}`,
      name: `${FIRST[seq % FIRST.length]} ${LAST[(seq * 7) % LAST.length]}`,
      phone: `9${String(randomInt(100000000, 999999999))}`,
      attendancePct: opts.fail?.includes(i) ? 50 : 85,
      theoryMarks: 70,
      practicalMarks: opts.practical === false ? null : (opts.practical ?? 75),
    };
  });
}

export async function createBatch(centre: string, courseCode: string, rows: CandidateRow[], title = `Batch ${courseCode} ${runId}-${++seq}`) {
  const token = await tokenOf(centre);
  const b = await api('batch', '/batches', { token, json: { courseCode, title } });
  if (b.status !== 201) throw new Error(`create batch: ${JSON.stringify(b.body)}`);
  const up = await api('batch', `/batches/${b.body.id}/candidates`, { token, json: { candidates: rows } });
  if (up.status !== 200) throw new Error(`add candidates: ${JSON.stringify(up.body)}`);
  return b.body.id as string;
}

export async function submit(centre: string, batchId: string) {
  const r = await api('batch', `/batches/${batchId}/submit`, { method: 'POST', token: await tokenOf(centre) });
  if (r.status !== 200) throw new Error(`submit: ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function caseFor(batchId: string, revision = 1) {
  const token = await tokenOf('state1');
  return waitFor(`review case for ${batchId}`, async () => {
    const r = await api('workflow', `/cases/by-batch/${batchId}`, { token });
    return r.status === 200 && r.body.revision >= revision ? r.body : undefined;
  });
}

let directory: Map<string, string> | undefined;
/** officer user id -> username */
export async function usernameOf(userId: string) {
  if (!directory) {
    const r = await api('identity', '/users', { token: await tokenOf('state1') });
    directory = new Map((r.body as any[]).map((u) => [u.id, u.username]));
  }
  return directory.get(userId)!;
}

export async function decide(username: string, caseId: string, decision: 'APPROVE' | 'REJECT' | 'RETURN', reason?: string) {
  return api('workflow', `/cases/${caseId}/decisions`, { token: await tokenOf(username), json: { decision, reason } });
}

/** Push a submitted batch through district (quorum), quality (if large) and state approval. */
export async function approveAll(batchId: string) {
  let c = await caseFor(batchId);
  const assignees = c.assignments.filter((a: any) => a.status === 'ACTIVE');
  for (const a of assignees) {
    const r = await decide(await usernameOf(a.officerId), c.id, 'APPROVE');
    if (r.status !== 200) throw new Error(`district approve: ${JSON.stringify(r.body)}`);
  }
  c = await caseFor(batchId);
  if (c.stage === 'QUALITY') {
    const r = await decide('quality1', c.id, 'APPROVE');
    if (r.status !== 200) throw new Error(`quality approve: ${JSON.stringify(r.body)}`);
  }
  const r = await decide('state1', c.id, 'APPROVE');
  if (r.status !== 200) throw new Error(`state approve: ${JSON.stringify(r.body)}`);
  return c.id as string;
}

export async function certificatesOf(batchId: string) {
  const r = await api('certificate', `/certificates?batchId=${batchId}&limit=1000`, { token: await tokenOf('state1') });
  // while the service restarts the gateway answers 502 with an HTML page: that is "unknown", not a list
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`certificate service answered ${r.status}`);
  return r.body as any[];
}

export async function waitCertificates(batchId: string, n: number, timeoutMs = 120_000) {
  return waitFor(`${n} certificates for ${batchId}`, async () => {
    const list = await certificatesOf(batchId);
    return list.length >= n ? list : undefined;
  }, timeoutMs, 1000);
}

export async function timeline(query: string) {
  const r = await api('activity', `/timeline?${query}`, { token: await tokenOf('state1') });
  return r.body as any[];
}

/** Resolves on the first real-time status push for a certificate (what an open public page receives). */
export function nextStatusPush(number: string, timeoutMs = 20_000): Promise<void> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return (async () => {
    const res = await fetch(`${GATEWAY}/api/activity/public/stream/certificates/${number}`, { signal: ctrl.signal });
    const reader = res.body!.getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('stream closed');
      buf += new TextDecoder().decode(value);
      if (buf.includes('event: status')) break;
    }
    clearTimeout(timer);
    ctrl.abort();
  })();
}

export const publicVerify = (number: string, code?: string) => http(`${VERIFICATION}/public/certificates/${number}${code ? `?code=${code}` : ''}`);

export async function createPartner(name: string, opts: { ratePerMinute?: number; burst?: number; webhook?: boolean } = {}) {
  const r = await api('verification', '/admin/partners', {
    token: await tokenOf('state1'),
    json: { name, ratePerMinute: opts.ratePerMinute ?? 60000, burst: opts.burst ?? 5000, webhookUrl: opts.webhook === false ? undefined : `${MOCKS_INTERNAL}/partners/${name}/webhook` },
  });
  if (r.status !== 201) throw new Error(`create partner: ${JSON.stringify(r.body)}`);
  await http(`${MOCKS}/partners/${name}/config`, { json: { secret: r.body.webhookSecret, down: false } });
  return r.body as { id: string; apiKey: string; webhookSecret: string };
}

export const partnerVerify = (apiKey: string, certificates: Array<{ number: string; candidateName?: string }>) =>
  http(`${VERIFICATION}/partner/v1/verifications`, { headers: { 'x-api-key': apiKey }, json: { certificates } });

export const mocks = {
  control: (channel: 'whatsapp' | 'sms', cfg: object) => http(`${MOCKS}/control/${channel}`, { json: cfg }),
  reset: () => http(`${MOCKS}/control/reset`, { method: 'POST' }),
  inbox: async (phone: string) => (await http(`${MOCKS}/phones/${encodeURIComponent(phone)}/inbox`)).body as any[],
  partnerReceived: async (name: string) => (await http(`${MOCKS}/partners/${name}/received`)).body as any[],
  partner: (name: string, cfg: object) => http(`${MOCKS}/partners/${name}/config`, { json: cfg }),
};

export const DEFAULT_POLICY = { districtQuorum: 2, largeBatchThreshold: 50, slaSeconds: { DISTRICT: 172800, QUALITY: 86400, STATE: 86400 } };
export async function setPolicy(p: typeof DEFAULT_POLICY) {
  const r = await api('workflow', '/policy', { method: 'PUT', token: await tokenOf('state1'), json: p });
  if (r.status !== 201) throw new Error(`policy: ${JSON.stringify(r.body)}`);
}
