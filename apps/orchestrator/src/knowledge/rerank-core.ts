/** One candidate's relevance as a reranker gave it. */
export interface RerankScore {
  index: number;
  score: number;
}

/**
 * The answer of a /rerank endpoint → scores by candidate index. Understands the Cohere / Jina / Voyage / Infinity shape
 * (`{results: [{index, relevance_score}]}`, also `data`) and the text-embeddings-inference shape (`[{index, score}]`). Throws on anything else.
 */
export function parseRerankResponse(json: unknown, candidates: number): RerankScore[] {
  const j = json as { results?: unknown; data?: unknown } | unknown[] | null;
  const list = Array.isArray(j) ? j : Array.isArray(j?.results) ? j.results : Array.isArray(j?.data) ? j.data : null;
  if (!list) throw new Error('the reranker answered in an unknown shape');
  const out: RerankScore[] = [];
  for (const r of list as { index?: unknown; relevance_score?: unknown; score?: unknown }[]) {
    const index = Number(r?.index);
    const score = Number(r?.relevance_score ?? r?.score);
    if (Number.isInteger(index) && index >= 0 && index < candidates && Number.isFinite(score)) out.push({ index, score });
  }
  if (!out.length) throw new Error('the reranker returned no scores');
  return out;
}

/** The candidate indexes best first, as the reranker scored them; a candidate it did not score goes after the scored ones in the old order. */
export function orderByRerank(count: number, scores: readonly RerankScore[]): { index: number; score: number | null }[] {
  const seen = new Map<number, number>();
  for (const s of scores) if (!seen.has(s.index)) seen.set(s.index, s.score);
  const scored = [...seen].map(([index, score]) => ({ index, score })).sort((a, b) => b.score - a.score);
  const rest = Array.from({ length: count }, (_, index) => index).filter((i) => !seen.has(i)).map((index) => ({ index, score: null }));
  return [...scored, ...rest];
}
