import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProvidersService } from './providers.service';

/** The test button of an embeddings / rerank provider talks to /embeddings and /rerank, never to a chat endpoint. */
const run = (type: 'embeddings' | 'rerank') => {
  const self = {
    embeddingEndpoint: async () => ({ url: 'http://x/v1/embeddings', headers: {}, model: 'm' }),
    rerankEndpoint: async () => ({ url: 'http://x/v1/rerank', headers: {}, model: 'm' }),
  };
  return (ProvidersService.prototype as unknown as { testService: (n: string, t: string, m: string) => Promise<{ ok: boolean; reply?: string; error?: string }> }).testService.call(self, 'p', type, 'm');
};
const reply = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

describe('testing a service provider', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('embeddings: a vector means it works', async () => {
    reply(200, { data: [{ embedding: [0.1, 0.2, 0.3] }] });
    expect(await run('embeddings')).toMatchObject({ ok: true, reply: 'a vector of 3 numbers' });
    expect((fetch as unknown as { mock: { calls: [string][] } }).mock.calls[0]![0]).toBe('http://x/v1/embeddings');
  });
  it('embeddings: an empty answer and an HTTP error are failures with the reason', async () => {
    reply(200, { data: [] });
    expect((await run('embeddings')).error).toMatch(/no vector/);
    reply(404, { error: 'no such model' });
    expect((await run('embeddings')).error).toMatch(/HTTP 404/);
  });
  it('rerank: scores mean it works (Cohere and TEI shapes)', async () => {
    reply(200, { results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] });
    expect((await run('rerank')).ok).toBe(true);
    reply(200, [{ index: 0, score: 0.2 }, { index: 1, score: 0.7 }]);
    expect((await run('rerank')).ok).toBe(true);
    reply(200, { results: [] });
    expect((await run('rerank')).ok).toBe(false);
  });
});
