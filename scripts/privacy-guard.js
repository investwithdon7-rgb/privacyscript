/**
 * Keeps private records out of commits and out of the published site.
 *
 *   node scripts/privacy-guard.js staged        (pre-commit hook)
 *   node scripts/privacy-guard.js message FILE  (commit-msg hook)
 *   node scripts/privacy-guard.js build         (after `next build`)
 *
 * Blocks:
 *  - any file under "PH records/" (private samples, some of real people);
 *  - fixtures, benchmark data or private samples inside the built site (out/);
 *  - any term from .private-terms.txt (git-ignored, one term per line, kept by
 *    the project owner: names and other details from private samples) in
 *    staged content, the commit message or the built site.
 * The terms file never leaves this machine and is never printed.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const mode = process.argv[2];
const termsFile = path.join(root, '.private-terms.txt');
const terms = fs.existsSync(termsFile)
  ? fs.readFileSync(termsFile, 'utf8').split(/\r?\n/).map((t) => t.trim()).filter((t) => t && !t.startsWith('#') && t.length >= 3)
  : [];
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termRes = terms.map((t) => new RegExp('(?<![\\p{L}\\p{N}])' + escapeRe(t) + '(?![\\p{L}\\p{N}])', 'iu'));
const hits = (text) => termRes.filter((re) => re.test(text)).length;
const problems = [];
const TEXT = /\.(?:ts|tsx|js|mjs|cjs|json|md|txt|html|css|py|ps1|yml|yaml|csv|vtt|srt|hl7|xml)$/i;

if (mode === 'staged') {
  const files = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  for (const f of files) {
    if (/^PH records(\/|\.zip$)/i.test(f)) problems.push(`${f}: private sample records are never committed`);
    else if (terms.length && TEXT.test(f)) {
      const content = execFileSync('git', ['show', `:${f}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const n = hits(content);
      if (n) problems.push(`${f}: contains ${n} term(s) from .private-terms.txt`);
    }
  }
  if (!terms.length) console.warn('[privacy-guard] .private-terms.txt is missing or empty: only the folder rule was checked.');
} else if (mode === 'message') {
  const msg = fs.readFileSync(process.argv[3], 'utf8');
  const n = hits(msg);
  if (n) problems.push(`commit message contains ${n} term(s) from .private-terms.txt`);
} else if (mode === 'build') {
  const out = path.join(root, 'out');
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(out, p).split(path.sep).join('/');
      if (/PH records|(^|\/)fixtures\/|benchmark-data|\.local\./i.test(rel)) problems.push(`out/${rel}: test or private data in the published site`);
      if (e.isDirectory()) walk(p);
      else if (terms.length && TEXT.test(e.name) && fs.statSync(p).size < 32 * 1024 * 1024) {
        const n = hits(fs.readFileSync(p, 'utf8'));
        if (n) problems.push(`out/${rel}: contains ${n} term(s) from .private-terms.txt`);
      }
    }
  })(out);
} else {
  console.error('usage: privacy-guard.js staged | message FILE | build');
  process.exit(2);
}

if (problems.length) {
  console.error(`[privacy-guard] blocked:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`[privacy-guard] ${mode}: ok${terms.length ? ` (${terms.length} private terms checked)` : ''}`);
