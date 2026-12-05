/**
 * After `next build`: list the app's own code files (out/_next/static/**:
 * JS and CSS, content-hashed) for the service worker to cache at install,
 * so every part of the app works offline after one online visit.
 * OCR data, WASM and the name model are NOT listed (large): they are cached
 * the first time they are used.
 */
const fs = require('fs');
const path = require('path');
const out = path.join(__dirname, '..', 'out');
const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '/privacyscript';
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|css|woff2)$/.test(e.name)) files.push(basePath + '/' + path.relative(out, p).split(path.sep).join('/'));
  }
})(path.join(out, '_next', 'static'));
const routes = ['/', '/process/', '/review/', '/output/', '/batch/', '/check/', '/guide/', '/key/'];
const extras = ['/manifest.json', '/logo.png'].map((p) => basePath + p);
// Each page's HTML and its exported router payload (index.txt).
const pages = routes.flatMap((p) => [basePath + p, basePath + p + 'index.txt']).filter((u) => fs.existsSync(path.join(out, u.slice(basePath.length + 1) || 'index.html')) || !u.endsWith('index.txt'));
const size = files.reduce((n, f) => n + fs.statSync(path.join(out, f.slice(basePath.length + 1))).size, 0);
fs.writeFileSync(path.join(out, 'precache.json'), JSON.stringify({ files: [...pages, ...extras, ...files] }));
console.log(`[write-precache] ${files.length} code files (${(size / 1048576).toFixed(1)} MB) + ${pages.length} pages`);
