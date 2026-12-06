import { describe, expect, it, vi } from 'vitest';
import { KnowledgeService } from './knowledge.service';

/** Three bases on two provider/model pairs; the embeddings provider hangs. A search must still answer with keywords, quickly. */
function make(embed: (p: string, m: string, t: string[], ms?: number) => Promise<number[][]>) {
  const prisma = { knowledgeChunk: { findMany: async () => [{ id: 'c1', text: 'hello' }] } };
  const svc = new KnowledgeService(prisma as never, {} as never, {} as never, {} as never) as unknown as Record<string, unknown>;
  const bases = [
    { id: 'a', name: 'a', embedProvider: 'p1', embedModel: 'm1' },
    { id: 'b', name: 'b', embedProvider: 'p1', embedModel: 'm1' },
    { id: 'c', name: 'c', embedProvider: 'p2', embedModel: 'm2' },
  ];
  svc.visible = async () => bases;
  svc.load = async () => ({
    rows: [{ docId: 'd', docTitle: 'D', source: 's', idx: 0, heading: '', chunkId: 'c1' }],
    bm25: { search: () => [{ idx: 0, score: 1 }] },
    vectors: [new Float32Array([1, 0])],
  });
  svc.embed = embed;
  return svc as unknown as KnowledgeService;
}

describe('search when the embeddings provider is down', () => {
  it('answers with keywords, names the reason, and asks each failing provider/model only once', async () => {
    const embed = vi.fn(async () => {
      throw new Error('HTTP 503');
    });
    const { hits, note } = await make(embed).search('hello');
    expect(hits.length).toBeGreaterThan(0);
    expect(note).toMatch(/Semantic search is off.*HTTP 503/);
    expect(embed).toHaveBeenCalledTimes(2); // p1/m1 once (not for base b too), p2/m2 once
  });
  it('a provider that hangs is cut off by the search budget, not the 120 s of indexing', async () => {
    const seen: (number | undefined)[] = [];
    const embed = vi.fn(async (_p: string, _m: string, _t: string[], ms?: number) => {
      seen.push(ms);
      throw new Error('timeout');
    });
    await make(embed).search('hello');
    expect(seen[0]).toBeLessThanOrEqual(4_000);
  });
});

describe('search with a reranker', () => {
  function withRanker(rerank: (...a: unknown[]) => Promise<{ index: number; score: number }[]>) {
    const texts = [{ id: 'c1', text: 'first' }, { id: 'c2', text: 'second' }];
    const prisma = { knowledgeChunk: { findMany: async () => texts } };
    const svc = new KnowledgeService(prisma as never, {} as never, {} as never, {} as never) as unknown as Record<string, unknown>;
    svc.visible = async () => [{ id: 'a', name: 'a', embedProvider: null, embedModel: null, rerankProvider: 'rr', rerankModel: 'bge-reranker-v2-m3' }];
    svc.load = async () => ({
      rows: [
        { docId: 'd1', docTitle: 'D1', source: 's', idx: 0, heading: '', chunkId: 'c1' },
        { docId: 'd2', docTitle: 'D2', source: 's', idx: 1, heading: '', chunkId: 'c2' },
      ],
      bm25: { search: () => [{ idx: 0, score: 2 }, { idx: 1, score: 1 }] },
      vectors: [],
    });
    svc.rerank = rerank;
    return svc as unknown as KnowledgeService;
  }
  it('puts the passage the reranker likes first, and reports its score', async () => {
    const { hits, note } = await withRanker(async () => [{ index: 0, score: 0.1 }, { index: 1, score: 0.9 }]).search('q');
    expect(hits.map((h) => h.docId)).toEqual(['d2', 'd1']);
    expect(hits[0]!.score).toBe(0.9);
    expect(note).toBeUndefined();
  });
  it('keeps the first-pass order and says why when the reranker is down', async () => {
    const { hits, note } = await withRanker(async () => {
      throw new Error('HTTP 502');
    }).search('q');
    expect(hits.map((h) => h.docId)).toEqual(['d1', 'd2']);
    expect(note).toMatch(/Reranking is off.*HTTP 502/);
  });
});
