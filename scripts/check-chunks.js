/**
 * After `next build`: every code chunk a page or worker can ask for must exist.
 * An incremental build once produced a runtime that requested the name-model
 * worker under a file name that was never written (404), so names were not
 * checked by the model in that build. This fails the build instead.
 *
 * Reads each webpack runtime's chunk-file map (the `.u=function(e){…}` that
 * turns a chunk id into "static/chunks/<name|id>.<hash>.js") and checks the files.
 */
const fs = require('fs');
const path = require('path');
const out = path.join(__dirname, '..', 'out');
const chunksDir = path.join(out, '_next', 'static', 'chunks');
const objRe = /\(\{([0-9]+:"[^"]*"(?:,[0-9]+:"[^"]*")*)\}\)/g;
const parseObj = (s) => Object.fromEntries(s.split(',').map((kv) => kv.split(':')).map(([k, v]) => [k, v.replace(/"/g, '')]));

let checked = 0;
const missing = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js')) {
      const src = fs.readFileSync(p, 'utf8');
      const at = src.indexOf('.u=function(e){');
      if (at < 0) continue;
      const body = src.slice(at, at + 20000);
      const end = body.indexOf('".js"');
      if (end < 0) continue;
      const fn = body.slice(0, end);
      const objs = [...fn.matchAll(objRe)].map((m) => parseObj(m[1]));
      if (objs.length === 0) continue;
      // Last map holds the hashes; an earlier one (if any) holds chunk names.
      const hashes = objs[objs.length - 1];
      const names = objs.length > 1 ? objs[0] : {};
      for (const [id, hash] of Object.entries(hashes)) {
        const file = `${names[id] || id}.${hash}.js`;
        checked++;
        if (!fs.existsSync(path.join(chunksDir, file))) missing.push(`${path.relative(out, p)} → ${file}`);
      }
    }
  }
})(path.join(out, '_next', 'static'));

if (missing.length) {
  console.error(`[check-chunks] ${missing.length} chunk file(s) referenced but not built:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
console.log(`[check-chunks] ${checked} chunk references, all present`);
