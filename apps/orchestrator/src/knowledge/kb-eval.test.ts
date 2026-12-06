import { describe, expect, it } from 'vitest';
// @ts-expect-error — a plain ESM script
import { isRight, percentile, scoreQuestion, summarize } from '../../../../scripts/kb-eval.mjs';

const hit = (source: string, text = '') => ({ source, docTitle: source, text });

describe('kb-eval scoring', () => {
  it('a hit is right by file name, with or without the extension and path', () => {
    expect(isRight(hit('docs/01_Darbo-Taisykles.lt.docx'), '01_darbo-taisykles.lt.docx')).toBe(true);
    expect(isRight(hit('other.pdf'), '01_darbo-taisykles.lt.docx')).toBe(false);
  });
  it('recall, reciprocal rank and key facts', () => {
    const q = { sources: ['a.pdf', 'b.pdf'], key_facts: ['25', 'zzz'] };
    const hits = [hit('x.pdf', 'nothing'), hit('a.pdf', 'there are 25 days'), hit('b.pdf', 'tail')];
    expect(scoreQuestion(q, hits, 2)).toEqual({ recall: 0.5, rr: 0.5, facts: 0.5 });
    expect(scoreQuestion(q, hits, 3).recall).toBe(1);
    expect(scoreQuestion(q, [hit('x.pdf')], 5)).toMatchObject({ recall: 0, rr: 0 });
  });
  it('p95 and the per-type summary', () => {
    expect(percentile([1, 2, 3, 4, 100], 95)).toBe(100);
    expect(percentile([], 95)).toBe(0);
    const s = summarize([
      { recall: 1, rr: 1, facts: 1, ms: 10, type: ['fact'] },
      { recall: 0, rr: 0, facts: null, ms: 30, type: ['fact', 'table'] },
    ]);
    expect(s.recall).toBe(0.5);
    expect(s.by.table).toMatchObject({ n: 1, recall: 0 });
    expect(s.p95).toBe(30);
  });
});
