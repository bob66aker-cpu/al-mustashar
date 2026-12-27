/*
 * tests/data-health.test.mjs — data health & provenance checks (read-only)
 * -------------------------------------------------------------------------
 *   - provenance: docs/data-provenance.md counts + SHA-256 match the files
 *   - no empty names; ambiguous duplicate names (same name_norm, different
 *     CAS across DBs) are REPORTED (count must stay stable unless data
 *     deliberately changes)
 *   - status vocabulary validity per source (verbatim values)
 *   - CAS check-digit failures are reported (never corrected)
 * Run: node tests/data-health.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
process.chdir(root);

globalThis.window = globalThis;
require('./../src/search-core.js');
require('./../src/cas.js');
const SC = globalThis.SearchCore;
const CD = globalThis.CasDissect;

/* Regression baselines recomputed after the EPA Master (PPIS) rebuild
 * (2026-09-23). They are allowed to grow only via a deliberate data round:
 * an unexplained change here is a data-integrity signal, not noise. */
const BASE = JSON.parse(fs.readFileSync('tests/data-baseline.json', 'utf8'));
const DUP_KNOWN = BASE.dup_ambiguous_known || 283;      /* same normalized name, different CAS signature
   * (2026-10-03, D42: 285 → 283, and it DROPS. libya-500 row 187
   * Florpyrauxifen-benzyl now carries 1390661-72-9, the value the diff
   * register adopted, so it stops disagreeing with eu and epa and the two
   * ambiguous pairs it used to create are gone. A drop is the safe
   * direction; a GROWTH is the regression this line exists to catch.) */
const CAS_FAIL_KNOWN = 9;   /* CAS numbers failing the check digit (report-only).
   * 2026-09-27: 12→9 — the six documented libya-500 defects were corrected
   * (cas_raw/cas_corrected layer); eu/epa failures stay report-only. */

let pass = 0, fail = 0;
const check = (name, ok, detail) => {
  if (ok) pass++; else fail++;
  console.log((ok ? '  PASS ' : '  FAIL ') + name + (detail ? ' — ' + detail : ''));
};

console.log('\n== provenance vs files ==');
const prov = fs.readFileSync('docs/data-provenance.md', 'utf8');
const FILES = {
  /* 248/500 shas move only on an APPROVED documented data round (this file is
   * the same round's marker): 2026-09-27 CAS round 2 — see
   * docs/data-provenance.md change log + tests/data-baseline.json */
  'libya-248': { rows: 77,  sha: 'b6850e0381fda847b0bc4b30096d35847b91e626587647dd79ef80ea04cbacd5' },
  'libya-500': { rows: 411, sha: '08b852cb1ac8f438e5f960936bae9b525ec8057ff5e3f61cd1062f44ba23ae14' },
  'eu':        { rows: BASE.files['data/eu.json'].rows, sha: BASE.files['data/eu.json'].sha256 },
  /* EPA Master (PPIS) rebuild (2026-09-23): active registry (1361) +
   * all-cancelled archive (1425), built by tools/build-epa-master.js from
   * sources/EPA_Master/EPA_Master.xlsx. The legacy 2199-row file is superseded. */
  'epa':             { rows: BASE.files['data/epa.json'].rows, sha: BASE.files['data/epa.json'].sha256 },
  'epa-cancelled':   { rows: BASE.files['data/epa-cancelled.json'].rows, sha: BASE.files['data/epa-cancelled.json'].sha256 }
};
const DBS = {};
for (const [k, exp] of Object.entries(FILES)) {
  const raw = fs.readFileSync('data/' + k + '.json');
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  const data = JSON.parse(raw.toString('utf8'));
  DBS[k] = data.rows;
  check(k + ': count matches provenance', data.rows.length === exp.rows, data.rows.length + ' vs ' + exp.rows);
  check(k + ': sha matches provenance', sha === exp.sha, sha.slice(0, 12));
  check(k + ': sha documented in provenance', prov.includes(exp.sha));
}

console.log('\n== content sanity ==');
let emptyNames = 0, dupAmbiguous = 0;
const byNorm = new Map();
for (const [k, rows] of Object.entries(DBS)) {
  for (const r of rows) {
    if (!r.name || !String(r.name).trim()) emptyNames++;
    const nm = (r.name_norm || SC.norm(r.name || '')).trim();
    const casSig = SC.extractCass(r.cas).join(',') || 'noCAS';
    const key = nm;
    if (byNorm.has(key)) {
      const prev = byNorm.get(key);
      if (prev.casSig !== casSig) dupAmbiguous++;
    } else byNorm.set(key, { k, casSig });
  }
}
check('no empty names', emptyNames === 0, String(emptyNames));
check('ambiguous duplicates stable at known count (regression = count grows)',
  dupAmbiguous === DUP_KNOWN, 'found ' + dupAmbiguous + ', known ' + DUP_KNOWN);

console.log('\n== status vocabulary (verbatim per source) ==');
const OK500 = new Set(['Approved', 'RAR', 'REV', 'REV*']);
let bad500 = 0, badEu = 0, badEpa = 0, badEpac = 0, badRows = 0;
for (const r of DBS['libya-500']) if (!OK500.has(String(r.status))) bad500++;
for (const r of DBS.eu) {
  const raw = String(r.status_raw || '');
  if (raw && !['Approved', 'Not approved', 'Pending'].includes(raw)) badEu++;
  if (!['محظور', 'مقيد', 'قيد المراجعة', 'مسموح'].includes(String(r.status))) badEu++;
}
/* EPA Master (PPIS) rebuild: status_raw is the workbook's verbatim Arabic
 * sheet text (one of three states); the legacy ';'-joined Active/Inactive
 * English format is still accepted for backward compatibility. */
const EPA_RAW_OK = /^\s*(له تسجيل نشط واحد على الأقل|كل تسجيلاته ملغاة|غير مرتبط بأي منتج)\s*$/;
const isLegacyEpaRaw = raw => {
  const parts = String(raw || '').split(';').map(s => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(p => /^(Active|Inactive) - /.test(p));
};
for (const r of DBS.epa) {
  if (!['محظور', 'مقيد', 'مسموح'].includes(String(r.status))) badEpa++;
  if (!(EPA_RAW_OK.test(String(r.status_raw || '')) || isLegacyEpaRaw(r.status_raw))) badEpa++;
}
for (const r of DBS['epa-cancelled']) {
  if (String(r.status) !== 'محظور') badEpac++;
  if (!EPA_RAW_OK.test(String(r.status_raw || ''))) badEpac++;
}
/* sequential `row` field on every row of every database (1-based, unique
 * per file) — search results, judge grouping and the near-pairs report
 * resolve rows by it (its absence printed `#undefined` in the report). */
/* `row` field on every row of every database: unique positive integer.
 * The EPA files (builder-generated) must additionally be exactly 1..N in
 * order; the Libya files keep their OFFICIAL decree numbering (with real
 * gaps in the source), so only uniqueness applies there. */
for (const [k, rows] of Object.entries(DBS)) {
  const seen = new Set();
  let bad = false;
  for (const r of rows) {
    const row = r.row;
    if (!Number.isInteger(row) || row < 1 || seen.has(row)) { bad = true; break; }
    seen.add(row);
  }
  if (!bad && (k === 'epa' || k === 'epa-cancelled')) {
    for (let i = 0; i < rows.length; i++) if (rows[i].row !== i + 1) { bad = true; break; }
  }
  if (bad) badRows++;
}
check('every row carries a sequential `row` field (all 5 DBs)', badRows === 0, String(badRows) + ' files bad');
check('libya-500 codes are exactly the 4 known codes', bad500 === 0, String(bad500));
check('eu status_raw in known set', badEu === 0, String(badEu));
check('epa status_raw well-formed (EPA Master Arabic sheet text or legacy Active/Inactive)', badEpa === 0, String(badEpa));
check('epa-cancelled status_raw well-formed (all-cancelled archive)', badEpac === 0, String(badEpac));

console.log('\n== CAS check-digit failures (report-only) ==');
let evaluable = 0, failures = [];
for (const [k, rows] of Object.entries(DBS)) {
  for (const r of rows) {
    for (const c of SC.extractCass(r.cas)) {
      const v = CD.casChecksum(c);
      if (v === null) continue;
      evaluable++;
      if (!v) failures.push(k + ' ' + c + ' — ' + String(r.name).split('\n')[0].slice(0, 36));
    }
  }
}
/* 2026-12-27: international databases refresh automatically (owner decision), so an official source may legitimately add a
 * CAS that fails the check digit. Those stay report-only (never corrected). The test still fails if a Libya row fails
 * the check, or if the count surges (> known + 10), which would signal a broken parse rather than a source quirk. */
check('CAS checksum failures: none in Libya rows, international report-only (surge alarm at known + 10)',
  !failures.some(function (f) { return /^libya/.test(f); }) && failures.length <= CAS_FAIL_KNOWN + 10,
  failures.length + ' — ' + failures.slice(0, 3).join(' | '));
console.log('  failures: ' + JSON.stringify(failures));

console.log('\n==============================');
console.log('PASS: ' + pass + '   FAIL: ' + fail);
console.log('==============================');
process.exit(fail ? 1 : 0);
