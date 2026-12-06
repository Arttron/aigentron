import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { convertWithDocling, doclingConfig, resetDoclingStateCache } from './docling-client';
import { extractDocument } from './extract';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetDoclingStateCache();
});

describe('doclingConfig', () => {
  it('is off without an address, and "off" switches it off', () => {
    expect(doclingConfig({ DATA_DIR: '/nonexistent' })).toBeNull();
    expect(doclingConfig({ DOCLING_URL: 'off' })).toBeNull();
    expect(doclingConfig({ DOCLING_URL: 'not a url' })).toBeNull();
  });
  it('takes the address, OCR settings and the time limit from the environment', () => {
    expect(doclingConfig({ DOCLING_URL: 'http://127.0.0.1:5001/', DOCLING_OCR_ENGINE: 'tesseract', DOCLING_OCR_LANGS: 'lit, rus eng', DOCLING_TIMEOUT_MS: '60000' })).toEqual({
      url: 'http://127.0.0.1:5001',
      ocrEngine: 'tesseract',
      ocrLangs: ['lit', 'rus', 'eng'],
      timeoutMs: 60_000,
    });
  });
});

describe('doclingConfig with the add-on installed', () => {
  const withState = (fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'dl-'));
    try {
      mkdirSync(join(dir, 'addons', 'docling'), { recursive: true });
      writeFileSync(join(dir, 'addons', 'docling', 'state.json'), JSON.stringify({ enabled: true, endpoints: { api: 'http://127.0.0.1:5001' }, ocr: { engine: 'tesseract', langs: ['lit', 'rus', 'eng'] } }));
      resetDoclingStateCache();
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it('takes the address and the OCR settings from the add-on state', () => {
    withState((dir) => expect(doclingConfig({ DATA_DIR: dir })).toMatchObject({ url: 'http://127.0.0.1:5001', ocrEngine: 'tesseract', ocrLangs: ['lit', 'rus', 'eng'] }));
  });
  it('lets the environment win, and does not lend the add-on\'s OCR settings to another server', () => {
    withState((dir) => expect(doclingConfig({ DATA_DIR: dir, DOCLING_OCR_ENGINE: 'easyocr', DOCLING_OCR_LANGS: 'lt,ru' })).toMatchObject({ ocrEngine: 'easyocr', ocrLangs: ['lt', 'ru'] }));
    withState((dir) => expect(doclingConfig({ DATA_DIR: dir, DOCLING_URL: 'http://other:5001' })).toMatchObject({ url: 'http://other:5001', ocrEngine: '', ocrLangs: [] }));
  });
});

describe('convertWithDocling', () => {
  const cfg = { url: 'http://docling:5001', ocrEngine: 'tesseract', ocrLangs: ['lit', 'eng'], timeoutMs: 5000 };
  it('posts the file with the options and returns the Markdown', async () => {
    const calls: { url: string; form: FormData }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { body: FormData }) => {
      calls.push({ url, form: init.body });
      return new Response(JSON.stringify({ status: 'success', document: { md_content: '# Title\n\ntext\n' } }), { status: 200 });
    });
    expect(await convertWithDocling(cfg, 'a.pdf', Buffer.from('%PDF'))).toBe('# Title\n\ntext');
    expect(calls[0]!.url).toBe('http://docling:5001/v1/convert/file');
    expect(calls[0]!.form.get('to_formats')).toBe('md');
    expect(calls[0]!.form.get('ocr_engine')).toBe('tesseract');
    expect(calls[0]!.form.getAll('ocr_lang')).toEqual(['lit', 'eng']);
    expect((calls[0]!.form.get('files') as File).name).toBe('a.pdf');
  });
  it('explains an HTTP error and an empty result', async () => {
    vi.stubGlobal('fetch', async () => new Response('boom', { status: 500 }));
    await expect(convertWithDocling(cfg, 'a.pdf', Buffer.from('x'))).rejects.toThrow(/HTTP 500/);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ status: 'failure', document: { md_content: '' }, errors: [{ error_message: 'bad pdf' }] }), { status: 200 }));
    await expect(convertWithDocling(cfg, 'a.pdf', Buffer.from('x'))).rejects.toThrow(/no text.*bad pdf/);
  });
});

describe('extractDocument with Docling', () => {
  it('uses Docling for a PDF / Word file, and the built-in reader for everything else', async () => {
    vi.stubEnv('DOCLING_URL', 'http://docling:5001');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'success', document: { md_content: '# From Docling' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await extractDocument('x.docx', Buffer.from('zip'))).toBe('# From Docling');
    expect(await extractDocument('x.md', Buffer.from('# plain'))).toContain('plain');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('falls back to the built-in reader when Docling is down (a damaged file then fails there, with its own message)', async () => {
    vi.stubEnv('DOCLING_URL', 'http://docling:5001');
    vi.stubGlobal('fetch', async () => {
      throw new Error('connect ECONNREFUSED');
    });
    await expect(extractDocument('x.docx', Buffer.from('not a zip'))).rejects.not.toThrow(/ECONNREFUSED/);
  });
});
