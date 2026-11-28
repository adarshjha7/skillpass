import { inArray, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { CertificateSnapshot, DbOrTx, Logger } from '@skillpass/common';
import { cacheInvalidations, certificateView } from './schema.js';

export const CERT_SUBJECTS = ['sp.certificate.issued', 'sp.certificate.revoked', 'sp.certificate.replaced'];
export type ViewTable = 'certificate_view' | 'certificate_view_rebuild';

export interface ViewRow {
  number: string;
  certificateId: string;
  status: string;
  candidateName: string;
  courseCode: string;
  courseName: string;
  centreName: string;
  districtId: string;
  issuedAt: string;
  revokedAt: string | null;
  replacedByNumber: string | null;
  replacesNumber: string | null;
  codeHash: string;
  version: number;
}

/**
 * Upsert a certificate snapshot, but only if it is newer than what we hold. Duplicates and
 * out-of-order deliveries therefore converge on the same state, and replay is idempotent.
 * Returns true when the row changed.
 */
export async function applySnapshot(tx: DbOrTx, table: ViewTable, s: CertificateSnapshot): Promise<boolean> {
  const t = sql.raw(table);
  const res = await tx.execute(sql`
    insert into ${t} (number, certificate_id, status, candidate_name, course_code, course_name, centre_name, district_id,
                      issued_at, revoked_at, replaced_by_number, replaces_number, code_hash, version, updated_at)
    values (${s.number}, ${s.id}, ${s.status}, ${s.candidateName}, ${s.courseCode}, ${s.courseName}, ${s.centreName}, ${s.districtId},
            ${s.issuedAt}, ${s.revokedAt}, ${s.replacedByNumber}, ${s.replacesNumber}, ${s.verificationCodeHash}, ${s.version}, now())
    on conflict (number) do update set
      status = excluded.status, candidate_name = excluded.candidate_name, revoked_at = excluded.revoked_at,
      replaced_by_number = excluded.replaced_by_number, replaces_number = excluded.replaces_number,
      version = excluded.version, updated_at = now()
    where ${t}.version < excluded.version
    returning number`);
  return res.rows.length > 0;
}

export function toRow(r: Record<string, unknown>): ViewRow {
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v));
  return {
    number: String(r.number),
    certificateId: String(r.certificate_id ?? r.certificateId),
    status: String(r.status),
    candidateName: String(r.candidate_name ?? r.candidateName),
    courseCode: String(r.course_code ?? r.courseCode),
    courseName: String(r.course_name ?? r.courseName),
    centreName: String(r.centre_name ?? r.centreName),
    districtId: String(r.district_id ?? r.districtId),
    issuedAt: iso(r.issued_at ?? r.issuedAt)!,
    revokedAt: iso(r.revoked_at ?? r.revokedAt),
    replacedByNumber: (r.replaced_by_number ?? r.replacedByNumber ?? null) as string | null,
    replacesNumber: (r.replaces_number ?? r.replacesNumber ?? null) as string | null,
    codeHash: String(r.code_hash ?? r.codeHash),
    version: Number(r.version),
  };
}

export async function readRows(db: DbOrTx, numbers: string[]): Promise<Map<string, ViewRow>> {
  if (!numbers.length) return new Map();
  const rows = await db.select().from(certificateView).where(inArray(certificateView.number, numbers));
  return new Map(rows.map((r) => [r.number, toRow(r as unknown as Record<string, unknown>)]));
}

// ---------------- cache ----------------

const CACHE_TTL = 60;
const NEGATIVE_TTL = 10;
const key = (n: string) => `cert:${n}`;

/** Only overwrite the cached copy with a newer (or equal) version: a slow reader can never put back stale data. */
const SET_IF_NEWER = `
local cur = redis.call('GET', KEYS[1])
if cur then
  local v = tonumber(string.match(cur, '"version":(%-?%d+)'))
  if v and v > tonumber(ARGV[2]) then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
return 1`;

export class CertCache {
  constructor(
    private readonly redis: Redis,
    private readonly log: Logger,
  ) {}

  get ready() {
    return this.redis.status === 'ready';
  }

  async get(numbers: string[]): Promise<Map<string, ViewRow | null>> {
    const out = new Map<string, ViewRow | null>();
    if (!this.ready || !numbers.length) return out;
    const values = await this.redis.mget(...numbers.map(key));
    values.forEach((v, i) => {
      if (v === null) return;
      const parsed = JSON.parse(v) as ViewRow | { missing: true; version: number };
      out.set(numbers[i]!, 'missing' in parsed ? null : parsed);
    });
    return out;
  }

  async put(row: ViewRow) {
    if (!this.ready) return;
    await this.redis.eval(SET_IF_NEWER, 1, key(row.number), JSON.stringify(row), row.version, CACHE_TTL);
  }

  async putMissing(number: string) {
    if (!this.ready) return;
    // version -1: any real row replaces it immediately
    await this.redis.set(key(number), JSON.stringify({ missing: true, version: -1 }), 'EX', NEGATIVE_TTL, 'NX');
  }

  /** Called after the view changed. If Redis is unreachable, remember to invalidate later. */
  async refresh(db: DbOrTx, row: ViewRow) {
    try {
      if (!this.ready) throw new Error('redis not ready');
      await this.put(row);
    } catch (err) {
      this.log.warn({ number: row.number, err: (err as Error).message }, 'cache refresh failed; queued invalidation');
      await db.insert(cacheInvalidations).values({ number: row.number }).onConflictDoNothing();
    }
  }

  async del(numbers: string[]) {
    if (numbers.length) await this.redis.del(...numbers.map(key));
  }

  async flushAll() {
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', 'cert:*', 'COUNT', 500);
      cursor = next;
      if (keys.length) await this.redis.del(...keys);
    } while (cursor !== '0');
  }
}

export const snapshotToRow = (s: CertificateSnapshot): ViewRow => ({
  number: s.number,
  certificateId: s.id,
  status: s.status,
  candidateName: s.candidateName,
  courseCode: s.courseCode,
  courseName: s.courseName,
  centreName: s.centreName,
  districtId: s.districtId,
  issuedAt: s.issuedAt,
  revokedAt: s.revokedAt,
  replacedByNumber: s.replacedByNumber,
  replacesNumber: s.replacesNumber,
  codeHash: s.verificationCodeHash,
  version: s.version,
});
