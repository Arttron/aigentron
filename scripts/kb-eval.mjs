#!/usr/bin/env node
/**
 * Measures the quality of knowledge-base search: Recall@K, MRR and the 95th percentile of the latency, for keyword search (BM25),
 * hybrid (+ meaning) and hybrid + reranker, over a file of questions with the documents that answer them.
 *
 *   node scripts/kb-eval.mjs --kb <base name> --questions questions.json [--api http://localhost:3000/api] [--token T]
 *                            [--k 5] [--modes keyword,hybrid,rerank] [--json out.json]
 *
 * questions.json: [{ "id", "question", "sources": ["file.pdf", …], "key_facts": ["25", …], "type": ["fact", …] }]
 * Questions without `sources` (no answer in the documents) are skipped. A hit is right when its source or title contains a
 * source's file name (without the extension). Recall@K = share of a question's sources found in the first K hits; MRR = 1 / rank of
 * the first right hit; "facts" = share of key_facts that appear in the text of the first K hits.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const stem = (f) => String(f).replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').toLowerCase();

export function isRight(hit, source) {
  const s = stem(source);
  return Boolean(s) && [hit.source, hit.docTitle].some((v) => String(v ?? '').toLowerCase().includes(s));
}

/** One question's scores from its ranked hits. */
export function scoreQuestion(q, hits, k) {
  const sources = (q.sources ?? []).map(String);
  const top = hits.slice(0, k);
  const found = sources.filter((s) => top.some((h) => isRight(h, s)));
  const first = hits.findIndex((h) => sources.some((s) => isRight(h, s)));
  const text = top.map((h) => String(h.text ?? '')).join('\n').toLowerCase();
  const facts = (q.key_facts ?? []).map((f) => String(f).toLowerCase());
  return {
    recall: sources.length ? found.length / sources.length : 0,
    rr: first >= 0 ? 1 / (first + 1) : 0,
    facts: facts.length ? facts.filter((f) => text.includes(f)).length / facts.length : null,
  };
}

export const percentile = (xs, p) => {
  if (!xs.length) return 0;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)];
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Summary of one mode: averages over the questions and the latency percentiles; `by` repeats it per question type. */
export function summarize(rows) {
  const facts = rows.map((r) => r.facts).filter((x) => x !== null);
  const one = (rs) => ({ n: rs.length, recall: mean(rs.map((r) => r.recall)), mrr: mean(rs.map((r) => r.rr)), facts: mean(rs.map((r) => r.facts).filter((x) => x !== null)), p50: percentile(rs.map((r) => r.ms), 50), p95: percentile(rs.map((r) => r.ms), 95) });
  const types = [...new Set(rows.flatMap((r) => r.type))];
  return { ...one(rows), factsKnown: facts.length, by: Object.fromEntries(types.map((t) => [t, one(rows.filter((r) => r.type.includes(t)))])) };
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []));
  if (!args.kb || !args.questions) {
    console.error('usage: node scripts/kb-eval.mjs --kb <name> --questions <file.json> [--api URL] [--token T] [--k 5] [--modes keyword,hybrid,rerank] [--json out.json]');
    process.exit(2);
  }
  const api = (args.api ?? process.env.LDS_API ?? 'http://localhost:3000/api').replace(/\/$/, '');
  const token = args.token ?? process.env.LDS_TOKEN;
  const k = Number(args.k ?? 5);
  const modes = (args.modes ?? 'keyword,hybrid,rerank').split(',');
  const questions = JSON.parse(readFileSync(args.questions, 'utf8')).filter((q) => (q.sources ?? []).length);
  const report = {};
  for (const mode of modes) {
    const rows = [];
    for (const q of questions) {
      const t0 = performance.now();
      const res = await fetch(`${api}/knowledge/${encodeURIComponent(args.kb)}/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ query: q.question, limit: Math.max(k, 10), mode }),
      });
      const ms = performance.now() - t0;
      if (!res.ok) throw new Error(`search failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      const { hits, note } = await res.json();
      rows.push({ id: q.id, type: [].concat(q.type ?? []), ms, note, ...scoreQuestion(q, hits, k) });
    }
    report[mode] = { summary: summarize(rows), rows };
  }
  const pct = (x) => `${(x * 100).toFixed(0)}%`.padStart(5);
  console.log(`questions: ${questions.length}, K=${k}\n`);
  console.log('mode       Recall@K   MRR  facts@K   p50 ms  p95 ms');
  for (const [mode, { summary: s }] of Object.entries(report)) console.log(`${mode.padEnd(10)} ${pct(s.recall)}   ${s.mrr.toFixed(2)}  ${pct(s.facts)}   ${String(Math.round(s.p50)).padStart(6)}  ${String(Math.round(s.p95)).padStart(6)}`);
  const types = Object.keys(Object.values(report)[0]?.summary.by ?? {});
  if (types.length) {
    console.log('\nRecall@K by question type');
    console.log(`${'type'.padEnd(14)}${modes.map((m) => m.padStart(9)).join('')}`);
    for (const t of types) console.log(`${t.padEnd(14)}${modes.map((m) => pct(report[m].summary.by[t]?.recall ?? 0).padStart(9)).join('')}   (n=${Object.values(report)[0].summary.by[t].n})`);
  }
  const warn = Object.entries(report).filter(([, r]) => r.rows.some((x) => x.note));
  for (const [mode] of warn) console.log(`\nnote: some ${mode} searches fell back (a model was down or slow) — the numbers are of the fallback.`);
  if (args.json) writeFileSync(args.json, JSON.stringify(report, null, 1));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => (console.error(e.message), process.exit(1)));
