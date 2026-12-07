/**
 * Name models served from this site (no third-party download at run time).
 *
 * Each model's .onnx file is stored as parts under 25 MiB with a
 * <file>.parts.json listing their SHA-256 (scripts/prepare-models.js). Here
 * the parts are fetched from our own origin, each is checked, and the whole
 * file is put once into the cache Transformers.js reads ('transformers-cache',
 * keyed by its local path). Verified parts are kept in a separate cache while
 * downloading, so an interrupted download resumes where it stopped; they are
 * deleted once the model is assembled.
 *
 * Where the browser has no Cache Storage (some private modes), the model is
 * assembled in memory for this tab and handed to Transformers.js through its
 * custom-cache hook.
 */

import manifestJson from '../../models/manifest.json';

const MODEL_CACHE = 'transformers-cache';
const PARTS_CACHE = 'privacyscript-model-parts';
/** Each stored file carries the SHA-256 it was verified against. */
const SHA_HEADER = 'X-PrivacyScript-SHA256';

interface ManifestModel {
  id: string;
  revision: string;
  files: Array<{ path: string; sha256: string }>;
}
const MODELS = (manifestJson as { models: ManifestModel[] }).models;

/** Folder of a model on this site: its id plus the pinned revision. */
export function modelDir(id: string): string {
  const m = MODELS.find((x) => x.id === id);
  if (!m) throw new Error(`Unknown model ${id}`);
  return `${id}@${m.revision.slice(0, 12)}`;
}

export interface PartsManifest {
  size: number;
  sha256: string;
  parts: Array<{ name: string; size: number; sha256: string }>;
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function openCache(name: string): Promise<Cache | null> {
  try {
    return typeof caches === 'undefined' ? null : await caches.open(name);
  } catch {
    return null;
  }
}

/** Files assembled in memory when Cache Storage is unavailable: path → bytes. */
const memory = new Map<string, Blob>();

/** For Transformers.js `env.customCache` (used only without Cache Storage). */
export const memoryCache = {
  async match(key: string | Request): Promise<Response | undefined> {
    const k = typeof key === 'string' ? key : key.url;
    const path = k.startsWith('http') ? new URL(k).pathname : k;
    const blob = memory.get(path);
    return blob ? new Response(blob) : undefined;
  },
  async put(): Promise<void> {
    /* files come from our own origin; nothing else to keep */
  },
};

/**
 * Make sure `<base>/<file>` (e.g. /privacyscript/models/<id>/onnx/model_quantized.onnx)
 * is available to Transformers.js, downloading and verifying its parts if
 * needed. Returns where it lives. Throws a plain-language error on failure;
 * nothing is fetched from anywhere but this site.
 */
export async function prepareModelFile(
  fileUrl: string,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<'browser-cache' | 'memory'> {
  const modelCache = await openCache(MODEL_CACHE);
  const expected = expectedSha(fileUrl);
  if (modelCache) await removeOldModelCopies(modelCache);
  if (modelCache) {
    const hit = await modelCache.match(fileUrl);
    // Only a copy verified against this release's pinned hash is used; an
    // older or unverified copy is removed and the file assembled again.
    if (hit && hit.headers.get(SHA_HEADER) === expected) return 'browser-cache';
    if (hit) await modelCache.delete(fileUrl);
  }
  if (memory.has(fileUrl)) return 'memory';

  const res = await fetch(fileUrl + '.parts.json', { signal });
  if (!res.ok) throw new Error('The name-detection model could not be loaded from this site.');
  const manifest = (await res.json()) as PartsManifest;
  if (manifest.sha256 !== expected) {
    throw new Error('The name-detection model on this site does not match this version of PrivacyScript, so it was not used. Reload the page and try again.');
  }
  const dir = fileUrl.slice(0, fileUrl.lastIndexOf('/') + 1);
  const partsCache = await openCache(PARTS_CACHE);

  const chunks: ArrayBuffer[] = [];
  let done = 0;
  for (const p of manifest.parts) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const url = dir + p.name;
    let buf: ArrayBuffer | null = null;
    const kept = partsCache ? await partsCache.match(url) : undefined;
    if (kept) {
      const b = await kept.arrayBuffer();
      if ((await sha256Hex(b)) === p.sha256) buf = b;
    }
    if (!buf) {
      const r = await fetch(url, { signal, cache: 'no-store' });
      if (!r.ok) throw new Error('Part of the name-detection model could not be downloaded from this site. Try again.');
      buf = await r.arrayBuffer();
      if ((await sha256Hex(buf)) !== p.sha256) {
        throw new Error('Part of the name-detection model did not match its checksum, so it was not used. Try again.');
      }
      try {
        await partsCache?.put(url, new Response(buf));
      } catch {
        /* storage full: resuming is just not possible */
      }
    }
    chunks.push(buf);
    done += p.size;
    onProgress?.(Math.round((100 * done) / manifest.size));
  }

  const blob = new Blob(chunks, { type: 'application/octet-stream' });
  // The Blob holds its own copy: let the parts go before the model is loaded
  // (single-threaded browsers hold the whole model again while loading it).
  chunks.length = 0;
  if (blob.size !== manifest.size) throw new Error('The name-detection model is incomplete. Try again.');
  let where: 'browser-cache' | 'memory' = 'memory';
  if (modelCache) {
    try {
      await modelCache.put(fileUrl, new Response(blob, { headers: { 'Content-Length': String(blob.size), [SHA_HEADER]: expected } }));
      // Only count it as stored once it can be read back.
      const back = await modelCache.match(fileUrl);
      if (back && back.headers.get(SHA_HEADER) === expected) where = 'browser-cache';
    } catch {
      /* quota: keep it for this tab only */
    }
  }
  if (where === 'memory') memory.set(fileUrl, blob);
  if (partsCache) {
    for (const p of manifest.parts) await partsCache.delete(dir + p.name).catch(() => false);
  }
  return where;
}

/** The pinned SHA-256 of a model file, from its URL (".../<id>@<rev>/<path>"). */
function expectedSha(fileUrl: string): string {
  for (const m of MODELS) {
    const dir = `/${modelDir(m.id)}/`;
    const at = fileUrl.indexOf(dir);
    if (at < 0) continue;
    const f = m.files.find((x) => x.path === fileUrl.slice(at + dir.length));
    if (f) return f.sha256;
  }
  throw new Error('This model file is not in the pinned list, so it was not used.');
}

/**
 * The small files of a model (config, tokenizer): fetched from this site,
 * checked against their pinned SHA-256 and stored where Transformers.js reads
 * them, so it never reads an unverified or older copy.
 */
export async function prepareSmallModelFiles(
  baseUrl: string,
  id: string,
  where: 'browser-cache' | 'memory',
  signal?: AbortSignal
): Promise<void> {
  const m = MODELS.find((x) => x.id === id);
  if (!m) throw new Error(`Unknown model ${id}`);
  const cache = where === 'browser-cache' ? await openCache(MODEL_CACHE) : null;
  for (const f of m.files.filter((x) => !x.path.endsWith('.onnx'))) {
    const url = `${baseUrl}${modelDir(id)}/${f.path}`;
    if (cache) {
      const hit = await cache.match(url);
      if (hit && hit.headers.get(SHA_HEADER) === f.sha256) continue;
      if (hit) await cache.delete(url);
    } else if (memory.has(url)) continue;
    const r = await fetch(url, { signal, cache: 'no-store' });
    if (!r.ok) throw new Error('Part of the name-detection model could not be loaded from this site. Try again.');
    const buf = await r.arrayBuffer();
    if ((await sha256Hex(buf)) !== f.sha256) {
      throw new Error('Part of the name-detection model did not match its checksum, so it was not used. Try again.');
    }
    if (cache) {
      await cache.put(url, new Response(buf, { headers: { 'Content-Type': 'application/json', [SHA_HEADER]: f.sha256 } }));
    } else {
      memory.set(url, new Blob([buf]));
    }
  }
}

let oldCopiesRemoved = false;
/**
 * Copies of models from earlier versions (other revisions, or the earlier
 * download from the model host) are never used again: free their space once
 * per tab.
 */
async function removeOldModelCopies(cache: Cache): Promise<void> {
  if (oldCopiesRemoved) return;
  oldCopiesRemoved = true;
  const current = MODELS.map((m) => `/${modelDir(m.id)}/`);
  try {
    for (const req of await cache.keys()) {
      const path = new URL(req.url).pathname;
      if (!current.some((d) => path.includes(d))) await cache.delete(req);
    }
  } catch {
    /* storage clean-up is best effort */
  }
}
