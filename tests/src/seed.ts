/**
 * Demo data: idempotent, safe to re-run (each step is skipped if its batch already exists). Creates
 * batches in every interesting state, issues real certificates through the real pipeline and registers
 * a partner portal.   docker compose run --rm seed      (or: npm run demo:seed  from the host)
 */
import { api, approveAll, candidates, caseFor, createBatch, createPartner, decide, GATEWAY, submit, tokenOf, usernameOf, waitCertificates, waitFor, waitHealthy } from './lib.js';

async function existing(centre: string, title: string) {
  const r = await api('batch', '/batches', { token: await tokenOf(centre) });
  return (r.body as any[]).find((b) => b.title === title);
}

async function step(label: string, centre: string, title: string, fn: () => Promise<void>) {
  if (await existing(centre, title)) return console.log(`  skip: ${label} (already there)`);
  console.log(`  ${label}…`);
  await fn();
}

async function main() {
  await waitHealthy(`${GATEWAY}/api/identity/health/live`);
  await waitFor('services ready', async () => (await api('batch', '/health/ready')).status === 200 && (await api('workflow', '/health/ready')).status === 200, 120_000, 2000);
  console.log('Seeding demo data:');

  await step('Batch approved and certified (Pune, Assistant Electrician)', 'centre.pune', 'DEMO Electrician Jan 2026', async () => {
    const b = await createBatch('centre.pune', 'ELEC-ASST', candidates(12, { fail: [3, 8] }), 'DEMO Electrician Jan 2026');
    await submit('centre.pune', b);
    await approveAll(b);
    await waitCertificates(b, 10);
  });
  await step('Batch waiting for district review (Pune, Retail)', 'centre.pune', 'DEMO Retail Feb 2026', async () => {
    const b = await createBatch('centre.pune', 'RETAIL-SA', candidates(8, { practical: false, fail: [1] }), 'DEMO Retail Feb 2026');
    await submit('centre.pune', b);
  });
  await step('Draft batch (Pune, Data Entry)', 'centre.pune', 'DEMO Data Entry Mar 2026 (draft)', async () => {
    await createBatch('centre.pune', 'DATA-ENTRY', candidates(5, { practical: 40 }), 'DEMO Data Entry Mar 2026 (draft)');
  });
  await step('Large batch at quality review (Nashik, 60 candidates)', 'centre.nashik', 'DEMO Nashik Electrician large batch', async () => {
    const b = await createBatch('centre.nashik', 'ELEC-ASST', candidates(60, { fail: [5, 17, 33] }), 'DEMO Nashik Electrician large batch');
    await submit('centre.nashik', b);
    const c = await caseFor(b);
    for (const a of c.assignments) await decide(await usernameOf(a.officerId), c.id, 'APPROVE');
  });

  const partners = await api('verification', '/admin/partners', { token: await tokenOf('state1') });
  if (!(partners.body as any[]).some((p) => p.name === 'demojobs')) {
    const p = await createPartner('demojobs');
    console.log(`  Partner "demojobs" API key (shown once): ${p.apiKey}`);
  }

  const certs = await api('certificate', '/certificates?limit=1', { token: await tokenOf('state1') });
  console.log('\nDemo data ready. Open the UI at http://localhost:8080/login (password for every account: "password").');
  if (certs.body[0]) console.log(`Verify a certificate: http://localhost:8080/v/${certs.body[0].number}`);
}

main().catch((err) => {
  console.error('Seeding failed:', err);
  process.exit(1);
});
