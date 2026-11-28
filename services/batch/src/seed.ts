import { sql } from 'drizzle-orm';
import type { Db } from '@skillpass/common';
import { courses, ruleVersions } from './schema.js';
import type { Criterion } from './rules.js';

const COURSES: Array<{ code: string; name: string; maxTheory: number; maxPractical: number; criteria: Criterion[] }> = [
  {
    code: 'ELEC-ASST',
    name: 'Assistant Electrician',
    maxTheory: 100,
    maxPractical: 100,
    criteria: [
      { id: 'min-attendance', label: 'Minimum attendance %', field: 'attendancePct', op: '>=', value: 75 },
      { id: 'min-theory', label: 'Minimum theory marks', field: 'theoryMarks', op: '>=', value: 40 },
      { id: 'min-practical', label: 'Minimum practical marks', field: 'practicalMarks', op: '>=', value: 50 },
    ],
  },
  {
    code: 'RETAIL-SA',
    name: 'Retail Sales Associate',
    maxTheory: 100,
    maxPractical: 0,
    criteria: [
      { id: 'min-attendance', label: 'Minimum attendance %', field: 'attendancePct', op: '>=', value: 70 },
      { id: 'min-theory-pct', label: 'Minimum theory %', field: 'theoryPct', op: '>=', value: 50 },
    ],
  },
  {
    code: 'DATA-ENTRY',
    name: 'Data Entry Operator',
    maxTheory: 100,
    maxPractical: 50,
    criteria: [
      { id: 'min-attendance', label: 'Minimum attendance %', field: 'attendancePct', op: '>=', value: 80 },
      { id: 'min-total', label: 'Minimum overall %', field: 'totalPct', op: '>=', value: 55 },
      { id: 'min-practical', label: 'Minimum practical marks', field: 'practicalMarks', op: '>=', value: 25 },
    ],
  },
];

/** Idempotent reference data: courses and their version-1 rules. */
export async function seedCourses(db: Db) {
  for (const c of COURSES) {
    await db.transaction(async (tx) => {
      await tx.insert(courses).values({ code: c.code, name: c.name, maxTheory: c.maxTheory, maxPractical: c.maxPractical }).onConflictDoNothing();
      await tx
        .insert(ruleVersions)
        .values({ courseCode: c.code, version: 1, criteria: c.criteria, note: 'Initial rules', createdBy: 'system', createdByName: 'System seed' })
        .onConflictDoNothing();
    });
  }
  await db.execute(sql`select 1`);
}
