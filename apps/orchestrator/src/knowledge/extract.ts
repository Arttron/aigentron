import { readFile, realpath, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { extractText as pdfText, getDocumentProxy } from 'unpdf';
import * as mammoth from 'mammoth';
import { Logger } from '@nestjs/common';
import { convertWithDocling, doclingConfig } from './docling-client';
import { extractText } from './kb-core';

const logger = new Logger('Extract');

/** Hostile / huge documents: bounded pages, bounded time, bounded unpacked size. */
const MAX_PDF_PAGES = 600;
// One budget for the WHOLE parse of a document (X-CF-6): it used to be 60 s per step, i.e. up to 2×60 s inside the upload request —
// longer than Cloudflare waits (100 s → 524) once the upload itself is counted.
const PARSE_TIMEOUT_MS = 45_000;
const MAX_UNPACKED_BYTES = 120 * 1024 * 1024;

/** Sum of the uncompressed sizes a ZIP (.docx) declares in its central directory — read BEFORE anything is inflated. */
export function zipUnpackedSize(buf: Buffer): number {
  let total = 0;
  for (let i = buf.indexOf('PK\x01\x02', 0, 'latin1'); i >= 0 && i + 28 <= buf.length; i = buf.indexOf('PK\x01\x02', i + 4, 'latin1')) total += buf.readUInt32LE(i + 24);
  return total;
}

const withTimeout = <T>(p: Promise<T>, what: string, deadline: number = Date.now() + PARSE_TIMEOUT_MS): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`Reading the ${what} took too long (over ${PARSE_TIMEOUT_MS / 1000} s) — it may be damaged or very complex.`)), Math.max(1, deadline - Date.now())).unref())]);

export const BINARY_DOC_EXTS = ['pdf', 'docx'] as const;
const ext = (name: string): string => (name.split('.').pop() ?? '').toLowerCase();
export const isReadableDoc = (name: string): boolean => (BINARY_DOC_EXTS as readonly string[]).includes(ext(name)) || extractText(name, Buffer.alloc(0)) !== null;

/** A document's bytes → text: plain text types directly, PDF (text layer, `[p. N]` markers) and Word (.docx, headings kept as Markdown). */
export async function extractDocument(name: string, data: Buffer): Promise<string> {
  const e = ext(name);
  // With a Docling server (the add-on, or DOCLING_URL) PDF and Word files are read by it: headings, tables and OCR of scans. Any failure falls back to the readers below.
  const docling = e === 'pdf' || e === 'docx' ? doclingConfig() : null;
  if (docling) {
    try {
      return await convertWithDocling(docling, name, data);
    } catch (err) {
      logger.warn(`Docling could not read "${name}" (${(err as Error).message.slice(0, 160)}) — using the built-in reader`);
    }
  }
  if (e === 'pdf') {
    const deadline = Date.now() + PARSE_TIMEOUT_MS; // shared by both steps below
    const pdf = await withTimeout(getDocumentProxy(new Uint8Array(data)), 'PDF', deadline);
    if (pdf.numPages > MAX_PDF_PAGES) throw new Error(`This PDF has ${pdf.numPages} pages; the limit is ${MAX_PDF_PAGES}. Split it into parts.`);
    const { text } = await withTimeout(pdfText(pdf, { mergePages: false }), 'PDF', deadline);
    const pages = (Array.isArray(text) ? text : [String(text)]).map((t, i) => ({ n: i + 1, t: t.replace(/[ \t]+\n/g, '\n').trim() }));
    const body = pages.filter((p) => p.t).map((p) => `[p. ${p.n}]\n${p.t}`).join('\n\n');
    if (body.replace(/\[p\. \d+\]/g, '').trim().length < 20) throw new Error('This PDF has no text layer (it is a scan). Text recognition (OCR) is not available yet — use a text version.');
    return body;
  }
  if (e === 'docx') {
    if (zipUnpackedSize(data) > MAX_UNPACKED_BYTES) throw new Error('That Word file unpacks to an unreasonable size — refusing to read it.');
    const r = await withTimeout((mammoth as unknown as { convertToMarkdown(i: { buffer: Buffer }): Promise<{ value: string }> }).convertToMarkdown({ buffer: data }), 'Word file');
    const text = r.value.replace(/\\([.#*_()\-[\]!])/g, '$1').trim();
    if (!text) throw new Error('That Word file has no text.');
    return text;
  }
  const text = extractText(name, data);
  if (text === null) throw new Error(`Files of this type (.${e}) cannot be read — use PDF, Word (.docx), text, Markdown, HTML or CSV.`);
  return text;
}

/** The most a document may weigh to be turned into text on request (a 25 MB PDF was parsed in full for a 12 000-character answer). */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 24;
const CACHE_MAX_CHARS = 8_000_000;
const textCache = new Map<string, string>(); // insertion order = age; "real path|mtime|size" → extracted text
const inFlight = new Map<string, Promise<string>>();

/**
 * The text of a document file, for `read_document`: extracted once per (path, mtime, size) and kept in memory, so reading a long document
 * in several slices (`from=…`) does not parse it again each time. Refuses files over 10 MB.
 */
export async function readDocumentText(file: string): Promise<string> {
  const real = await realpath(file);
  const st = await stat(real);
  if (!st.isFile()) throw new Error('That is not a file.');
  if (st.size > MAX_DOCUMENT_BYTES) throw new Error(`That file is too large to read (${Math.round(st.size / 1048576)} MB; the limit is ${MAX_DOCUMENT_BYTES / 1048576} MB).`);
  const key = `${real}|${Math.round(st.mtimeMs)}|${st.size}`;
  const hit = textCache.get(key);
  if (hit !== undefined) {
    textCache.delete(key); // refresh its place
    textCache.set(key, hit);
    return hit;
  }
  const running = inFlight.get(key);
  if (running) return running;
  const p = (async () => {
    const text = await extractDocument(basename(real), await readFile(real));
    textCache.set(key, text);
    let chars = 0;
    for (const v of textCache.values()) chars += v.length;
    for (const k of textCache.keys()) {
      if (textCache.size <= CACHE_MAX_ENTRIES && chars <= CACHE_MAX_CHARS) break;
      chars -= textCache.get(k)!.length;
      textCache.delete(k);
    }
    return text;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

export const documentCacheSize = (): number => textCache.size;
