import { describe, expect, it } from 'vitest';
import { evaluate, RuleSetSchema, type Criterion } from './rules.js';

const limits = { maxTheory: 100, maxPractical: 100 };
const rules: Criterion[] = [
  { id: 'min-attendance', label: 'Minimum attendance %', field: 'attendancePct', op: '>=', value: 75 },
  { id: 'min-theory', label: 'Minimum theory marks', field: 'theoryMarks', op: '>=', value: 40 },
  { id: 'min-practical', label: 'Minimum practical marks', field: 'practicalMarks', op: '>=', value: 50 },
];

describe('rule evaluation', () => {
  it('qualifies a candidate who meets every criterion', () => {
    const r = evaluate({ attendancePct: 80, theoryMarks: 60, practicalMarks: 70 }, rules, limits);
    expect(r.qualified).toBe(true);
    expect(r.reasons).toEqual([]);
  });
  it('explains every failed criterion', () => {
    const r = evaluate({ attendancePct: 60, theoryMarks: 30, practicalMarks: 70 }, rules, limits);
    expect(r.qualified).toBe(false);
    expect(r.reasons).toHaveLength(2);
    expect(r.reasons[0]).toContain('60');
  });
  it('treats boundaries as inclusive for >=', () => {
    expect(evaluate({ attendancePct: 75, theoryMarks: 40, practicalMarks: 50 }, rules, limits).qualified).toBe(true);
  });
  it('fails a required practical that is missing', () => {
    const r = evaluate({ attendancePct: 90, theoryMarks: 90, practicalMarks: null }, rules, limits);
    expect(r.qualified).toBe(false);
    expect(r.reasons[0]).toContain('no value');
  });
  it('computes derived percentages', () => {
    const r = evaluate({ attendancePct: 90, theoryMarks: 30, practicalMarks: 30 }, [{ id: 't', label: 'Total', field: 'totalPct', op: '>=', value: 30 }], {
      maxTheory: 100,
      maxPractical: 50,
    });
    expect(r.results[0]!.actual).toBe(40);
    expect(r.qualified).toBe(true);
  });
  it('raising the pass mark changes the outcome only under the new version', () => {
    const c = { attendancePct: 80, theoryMarks: 45, practicalMarks: 60 };
    const v2 = rules.map((r) => (r.id === 'min-theory' ? { ...r, value: 50 } : r));
    expect(evaluate(c, rules, limits).qualified).toBe(true);
    expect(evaluate(c, v2, limits).qualified).toBe(false);
  });
  it('rejects malformed rule sets', () => {
    expect(RuleSetSchema.safeParse({ criteria: [] }).success).toBe(false);
    expect(RuleSetSchema.safeParse({ criteria: [{ ...rules[0], field: 'hacker' }] }).success).toBe(false);
    expect(RuleSetSchema.safeParse({ criteria: [rules[0], rules[0]] }).success).toBe(false);
  });
});
