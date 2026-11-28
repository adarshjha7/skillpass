/** "Ravi Kumar Patil" -> "R*** K**** P****": enough for a holder to recognise, useless for harvesting. */
export function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0] + '*'.repeat(Math.max(2, w.length - 1)))
    .join(' ');
}

export function normaliseName(name: string): string {
  return name.normalize('NFKD').replace(/[^\p{L}\s]/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Recursively remove personal / secret fields before storing an event in the audit log. */
const REDACT = new Set(['phone', 'candidateLink', 'pdfLink', 'webhookSecret', 'apiKey']);
export function redact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(redact) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACT.has(k) ? '[redacted]' : redact(v);
    }
    return out as T;
  }
  return value;
}
