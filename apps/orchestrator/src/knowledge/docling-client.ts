import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** How to reach a Docling server (docling-serve) and how it should read a document. */
export interface DoclingConfig {
  /** `http://127.0.0.1:5001` — no trailing slash. */
  url: string;
  /** OCR engine for scans (`tesseract`, `easyocr` …); empty = the server's default. */
  ocrEngine: string;
  /** OCR languages in the engine's own codes (tesseract: `lit rus eng`; easyocr: `lt ru en`); empty = the server's default. */
  ocrLangs: string[];
  /** How long to wait for one document (a big scan takes minutes). */
  timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 300_000;
const STATE_TTL_MS = 30_000;
let stateCache: { at: number; state: AddonState | null } | null = null;

interface AddonState {
  url: string;
  ocrEngine: string;
  ocrLangs: string[];
}

/** The Docling add-on's `state.json` (written by `aigentron addon enable docling`): its address and the OCR settings it was installed with. Read at most every 30 s. */
function addonState(env: NodeJS.ProcessEnv): AddonState | null {
  const now = Date.now();
  if (stateCache && now - stateCache.at < STATE_TTL_MS) return stateCache.state;
  let state: AddonState | null = null;
  try {
    const file = join(env.DATA_DIR || '/opt/aigentron/data', 'addons', 'docling', 'state.json');
    const s = JSON.parse(readFileSync(file, 'utf8')) as { enabled?: boolean; endpoints?: { api?: string }; ocr?: { engine?: unknown; langs?: unknown } };
    if (s.enabled && typeof s.endpoints?.api === 'string') {
      state = {
        url: s.endpoints.api,
        ocrEngine: typeof s.ocr?.engine === 'string' ? s.ocr.engine : '',
        ocrLangs: Array.isArray(s.ocr?.langs) ? s.ocr.langs.filter((l): l is string => typeof l === 'string') : [],
      };
    }
  } catch {
    state = null;
  }
  stateCache = { at: now, state };
  return state;
}

/** Test hook: forget the cached add-on state. */
export function resetDoclingStateCache(): void {
  stateCache = null;
}

/**
 * Docling is used when `DOCLING_URL` is set, or when the Docling add-on is enabled on this server (its state file, which also carries the OCR engine and languages). `DOCLING_URL=off` switches it off.
 * `DOCLING_OCR_ENGINE`, `DOCLING_OCR_LANGS` (comma or space separated; they win over the add-on's), `DOCLING_TIMEOUT_MS` tune the reading.
 */
export function doclingConfig(env: NodeJS.ProcessEnv = process.env): DoclingConfig | null {
  const raw = (env.DOCLING_URL ?? '').trim();
  if (raw.toLowerCase() === 'off') return null;
  // the add-on's OCR settings are the defaults only for the add-on's own address, not for a server named by DOCLING_URL
  const addon = raw ? null : addonState(env);
  const url = (raw || addon?.url || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(url)) return null;
  const timeout = Number(env.DOCLING_TIMEOUT_MS);
  const envLangs = (env.DOCLING_OCR_LANGS ?? '').split(/[\s,]+/).filter(Boolean);
  return {
    url,
    ocrEngine: (env.DOCLING_OCR_ENGINE ?? '').trim() || addon?.ocrEngine || '',
    ocrLangs: envLangs.length ? envLangs : (addon?.ocrLangs ?? []),
    timeoutMs: Number.isFinite(timeout) && timeout >= 1000 ? timeout : DEFAULT_TIMEOUT_MS,
  };
}

/** A document → Markdown by Docling (headings, tables, OCR of scans). Throws with the reason when the server cannot do it. */
export async function convertWithDocling(cfg: DoclingConfig, name: string, data: Buffer): Promise<string> {
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(data)]), name);
  form.append('to_formats', 'md');
  form.append('do_ocr', 'true');
  form.append('table_mode', 'accurate');
  form.append('image_export_mode', 'placeholder');
  if (cfg.ocrEngine) form.append('ocr_engine', cfg.ocrEngine);
  for (const l of cfg.ocrLangs) form.append('ocr_lang', l);
  const res = await fetch(`${cfg.url}/v1/convert/file`, { method: 'POST', body: form, signal: AbortSignal.timeout(cfg.timeoutMs) });
  const body = await res.text();
  if (!res.ok) throw new Error(`Docling answered HTTP ${res.status}: ${body.slice(0, 200)}`);
  let j: { status?: string; document?: { md_content?: string | null }; errors?: { error_message?: string }[] };
  try {
    j = JSON.parse(body);
  } catch {
    throw new Error('Docling answered with something that is not JSON');
  }
  const md = (j.document?.md_content ?? '').trim();
  if (!md) throw new Error(`Docling returned no text (${j.status ?? 'no status'}${j.errors?.[0]?.error_message ? `: ${j.errors[0].error_message}` : ''})`);
  return md;
}
