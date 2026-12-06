import { describe, expect, it } from 'vitest';
import { orderByRerank, parseRerankResponse } from './rerank-core';

describe('parseRerankResponse', () => {
  it('reads the Cohere / Jina shape', () => {
    expect(parseRerankResponse({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }] }, 2)).toEqual([{ index: 1, score: 0.9 }, { index: 0, score: 0.2 }]);
  });
  it('reads the text-embeddings-inference shape (a bare array with `score`)', () => {
    expect(parseRerankResponse([{ index: 2, score: 3.1 }], 3)).toEqual([{ index: 2, score: 3.1 }]);
  });
  it('drops indexes that do not exist and throws when nothing is usable', () => {
    expect(parseRerankResponse({ results: [{ index: 5, relevance_score: 1 }, { index: 0, relevance_score: 0.5 }] }, 2)).toEqual([{ index: 0, score: 0.5 }]);
    expect(() => parseRerankResponse({ results: [{ index: 9, relevance_score: 1 }] }, 2)).toThrow(/no scores/);
    expect(() => parseRerankResponse({ error: 'x' }, 2)).toThrow(/unknown shape/);
  });
});

describe('orderByRerank', () => {
  it('best first; a candidate the reranker skipped keeps its place after the scored ones', () => {
    expect(orderByRerank(4, [{ index: 2, score: 0.1 }, { index: 3, score: 0.8 }])).toEqual([
      { index: 3, score: 0.8 },
      { index: 2, score: 0.1 },
      { index: 0, score: null },
      { index: 1, score: null },
    ]);
  });
});
