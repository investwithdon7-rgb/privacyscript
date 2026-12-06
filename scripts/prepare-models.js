/**
 * Self-hosted name models (no runtime download from any third party).
 *
 * models/manifest.json (committed) pins each model's exact revision and the
 * SHA-256 of every file. This script, run before dev/build:
 *   1. downloads any missing file from that exact revision into .cache/models
 *      (build time only; the browser never contacts Hugging Face),
 *   2. verifies its SHA-256 against the manifest (stops the build if wrong),
 *   3. copies small files to public/models/<id>@<revision>/ and splits each .onnx into
 *      parts under 25 MiB (Cloudflare's per-file limit) with a
 *      <file>.parts.json listing each part's SHA-256.
 * The browser reassembles and checks the parts once (src/engine/model-assets.ts).
 *
 * `node scripts/prepare-models.js --pin` fills in missing hashes (maintainers).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const MANIFEST = path.join(ROOT, 'models', 'manifest.json');
const CACHE = path.join(ROOT, '.cache', 'models');
const OUT = path.join(ROOT, 'public', 'models');
const PART = 20 * 1024 * 1024;
const pin = process.argv.includes('--pin');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function fetchFile(id, rev, file, dest) {
  const url = `https://huggingface.co/${id}/resolve/${rev}/${file}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  return buf;
}

(async () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  let changed = false;
  for (const m of manifest.models) {
    // Folders of earlier layouts (no revision in the name) are removed.
    fs.rmSync(path.join(OUT, m.id), { recursive: true, force: true });
    for (const f of m.files) {
      const cached = path.join(CACHE, m.id, m.revision, f.path);
      let buf = fs.existsSync(cached) ? fs.readFileSync(cached) : null;
      if (!buf) {
        console.log(`[prepare-models] downloading ${m.id}@${m.revision.slice(0, 8)} ${f.path}`);
        buf = await fetchFile(m.id, m.revision, f.path, cached);
      }
      const h = sha256(buf);
      if (!f.sha256 && pin) {
        f.sha256 = h;
        changed = true;
      } else if (h !== f.sha256) {
        fs.rmSync(cached, { force: true });
        throw new Error(`[prepare-models] SHA-256 mismatch for ${m.id} ${f.path}: got ${h}, manifest ${f.sha256}`);
      }
      // The folder carries the revision: a new release never reads an older
      // copy a browser cached under the same path.
      const dest = path.join(OUT, `${m.id}@${m.revision.slice(0, 12)}`, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (f.path.endsWith('.onnx')) {
        const parts = [];
        for (let i = 0, n = 0; i < buf.length; i += PART, n++) {
          const chunk = buf.subarray(i, Math.min(buf.length, i + PART));
          const name = `${path.basename(f.path)}.part${n}`;
          fs.writeFileSync(path.join(path.dirname(dest), name), chunk);
          parts.push({ name, size: chunk.length, sha256: sha256(chunk) });
        }
        fs.writeFileSync(dest + '.parts.json', JSON.stringify({ size: buf.length, sha256: h, parts }, null, 1));
        console.log(`[prepare-models] ${m.id}/${f.path}: ${(buf.length / 1048576).toFixed(1)} MB in ${parts.length} parts`);
      } else {
        fs.writeFileSync(dest, buf);
      }
    }
  }
  if (changed) fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
