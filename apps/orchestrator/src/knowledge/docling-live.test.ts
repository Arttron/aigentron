import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, vi } from 'vitest';
import { extractDocument } from './extract';

/**
 * A live comparison of the built-in readers and a running Docling server on a folder of PDF / Word files. Skipped unless DOCLING_LIVE_DIR is set:
 *   DOCLING_LIVE_DIR=/path/to/files DOCLING_URL=http://127.0.0.1:5001 [DOCLING_OCR_ENGINE=tesseract DOCLING_OCR_LANGS="lit rus eng"] [DOCLING_LIVE_OUT=/tmp/out] pnpm --filter @lds/orchestrator exec vitest run docling-live
 */
const dir = process.env.DOCLING_LIVE_DIR;
const stats = (t: string) => ({ chars: t.length, headings: (t.match(/^#{1,6} /gm) ?? []).length, tableRows: (t.match(/^\|.*\|\s*$/gm) ?? []).length });

describe.skipIf(!dir)('Docling vs the built-in readers (live)', () => {
  it('reads every file both ways', async () => {
    const files = readdirSync(dir!).filter((f) => /\.(pdf|docx)$/i.test(f)).sort();
    const out = process.env.DOCLING_LIVE_OUT;
    if (out) mkdirSync(out, { recursive: true });
    const url = process.env.DOCLING_URL;
    const rows: string[] = [];
    for (const f of files) {
      const data = readFileSync(join(dir!, f));
      const measure = async (docling: boolean) => {
        vi.stubEnv('DOCLING_URL', docling ? url! : 'off');
        const t0 = Date.now();
        try {
          const text = await extractDocument(f, data);
          if (docling && out) writeFileSync(join(out, `${f.replace(/\.[^.]+$/, '')}.md`), text);
          return { ok: true as const, s: ((Date.now() - t0) / 1000).toFixed(1), ...stats(text) };
        } catch (e) {
          return { ok: false as const, s: ((Date.now() - t0) / 1000).toFixed(1), error: (e as Error).message.slice(0, 70) };
        }
      };
      const fmt = (r: Awaited<ReturnType<typeof measure>>) => (r.ok ? `${r.s}s ${r.chars}ch ${r.headings}h ${r.tableRows}tr` : `${r.s}s FAIL: ${r.error}`);
      rows.push(`${f.padEnd(42)} | built-in: ${fmt(await measure(false)).padEnd(34)} | docling: ${fmt(await measure(true))}`);
    }
    console.log(`\n${rows.join('\n')}\n`);
    if (out) writeFileSync(join(out, '_table.txt'), `${rows.join('\n')}\n`);
  }, 1_800_000);
});
