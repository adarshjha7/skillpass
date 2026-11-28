import { z } from 'zod';

/**
 * Course rules are data: a list of criteria, each comparing one measurable field to a threshold.
 * The state office edits them through the API; a new immutable version is stored each time.
 */
export const FIELDS = ['attendancePct', 'theoryMarks', 'practicalMarks', 'theoryPct', 'practicalPct', 'totalPct'] as const;
export const OPS = ['>=', '>', '<=', '<', '=='] as const;

export const CriterionSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{2,40}$/, 'lowercase letters, digits and dashes'),
  label: z.string().min(2).max(100),
  field: z.enum(FIELDS),
  op: z.enum(OPS),
  value: z.number().finite(),
});
export type Criterion = z.infer<typeof CriterionSchema>;

export const RuleSetSchema = z
  .object({ criteria: z.array(CriterionSchema).min(1).max(20), note: z.string().max(500).optional() })
  .refine((r) => new Set(r.criteria.map((c) => c.id)).size === r.criteria.length, { message: 'criterion ids must be unique' });

export interface CourseLimits {
  maxTheory: number;
  maxPractical: number;
}

export interface CandidateScores {
  attendancePct: number;
  theoryMarks: number | null;
  practicalMarks: number | null;
}

export interface CriterionResult {
  criterionId: string;
  label: string;
  field: string;
  op: string;
  required: number;
  actual: number | null;
  passed: boolean;
  message: string;
}

const round = (n: number) => Math.round(n * 100) / 100;

function fieldValue(field: Criterion['field'], c: CandidateScores, limits: CourseLimits): number | null {
  switch (field) {
    case 'attendancePct':
      return c.attendancePct;
    case 'theoryMarks':
      return c.theoryMarks;
    case 'practicalMarks':
      return c.practicalMarks;
    case 'theoryPct':
      return c.theoryMarks === null || !limits.maxTheory ? null : round((c.theoryMarks / limits.maxTheory) * 100);
    case 'practicalPct':
      return c.practicalMarks === null || !limits.maxPractical ? null : round((c.practicalMarks / limits.maxPractical) * 100);
    case 'totalPct': {
      const max = limits.maxTheory + limits.maxPractical;
      if (!max || c.theoryMarks === null || (limits.maxPractical > 0 && c.practicalMarks === null)) return null;
      return round(((c.theoryMarks + (c.practicalMarks ?? 0)) / max) * 100);
    }
  }
}

function compare(actual: number, op: Criterion['op'], required: number): boolean {
  switch (op) {
    case '>=':
      return actual >= required;
    case '>':
      return actual > required;
    case '<=':
      return actual <= required;
    case '<':
      return actual < required;
    case '==':
      return actual === required;
  }
}

/** Pure function: same candidate + same rule version => same decision, forever. */
export function evaluate(c: CandidateScores, criteria: Criterion[], limits: CourseLimits) {
  const results: CriterionResult[] = criteria.map((cr) => {
    const actual = fieldValue(cr.field, c, limits);
    const passed = actual !== null && compare(actual, cr.op, cr.value);
    const message =
      actual === null
        ? `${cr.label}: no value recorded`
        : passed
          ? `${cr.label}: ${actual} ${cr.op} ${cr.value} ✓`
          : `${cr.label}: ${actual} does not meet ${cr.op} ${cr.value}`;
    return { criterionId: cr.id, label: cr.label, field: cr.field, op: cr.op, required: cr.value, actual, passed, message };
  });
  const qualified = results.every((r) => r.passed);
  return { qualified, results, reasons: results.filter((r) => !r.passed).map((r) => r.message) };
}
