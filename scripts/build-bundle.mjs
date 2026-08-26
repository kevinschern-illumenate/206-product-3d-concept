#!/usr/bin/env node
// Builds the two files Webflow serves.
//
//   illumenate-viewer.min.js       the loader. One script tag. No three.js.
//   illumenate-viewer.core.min.js  three.js + the viewer, fetched on demand.
//
// Both are self-executing IIFEs: no modules, no build step inside Webflow.

import { build } from 'esbuild';
import { statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, brotliCompressSync } from 'node:zlib';

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, 'dist');
const BUDGET_KB = 300;   // total added page weight, gzipped

const common = {
  bundle: true,
  format: 'iife',
  target: ['es2020', 'chrome90', 'firefox90', 'safari15', 'edge90'],
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
};

mkdirSync(OUT_DIR, { recursive: true });

const targets = [
  { entry: 'src/index.js', out: 'illumenate-viewer.min.js', label: 'loader' },
  { entry: 'src/core.js', out: 'illumenate-viewer.core.min.js', label: 'core (three.js + viewer)' },
];

const results = [];
for (const t of targets) {
  await build({
    ...common,
    entryPoints: [join(ROOT, t.entry)],
    outfile: join(OUT_DIR, t.out),
    // env.js is dynamically imported by the viewer; keep it in the same file
    // rather than emitting a third request for a few hundred bytes.
    splitting: false,
  });
  const raw = readFileSync(join(OUT_DIR, t.out));
  results.push({
    ...t,
    bytes: raw.length,
    gzip: gzipSync(raw, { level: 9 }).length,
    brotli: brotliCompressSync(raw).length,
  });
}

// Data the page also has to pull down before it can draw anything.
const extras = [];
for (const [label, file] of [
  ['profiles.json', 'public/profiles.json'],
  ['matcap (body)', 'public/matcaps/anodized-silver.png'],
  ['matcap (endcap)', 'public/matcaps/endcap-grey.png'],
]) {
  try {
    const raw = readFileSync(join(ROOT, file));
    const compressible = file.endsWith('.json');
    extras.push({
      label,
      bytes: raw.length,
      gzip: compressible ? gzipSync(raw, { level: 9 }).length : raw.length,
      note: compressible ? '' : ' (already compressed)',
    });
  } catch {
    extras.push({ label, bytes: 0, gzip: 0, note: ' (missing - run npm run profiles / matcaps)' });
  }
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const pad = (s, n) => String(s).padEnd(n);

console.log('\n  BUNDLE                          RAW      GZIP    BROTLI');
console.log(`  ${'-'.repeat(56)}`);
for (const r of results) {
  console.log(`  ${pad(r.out, 32)}${pad(kb(r.bytes), 9)}${pad(kb(r.gzip), 9)}${kb(r.brotli)}`);
  console.log(`    ${r.label}`);
}

console.log('\n  FETCHED ON FIRST HOVER');
for (const e of extras) {
  console.log(`  ${pad(e.label, 32)}${pad(kb(e.bytes), 9)}${kb(e.gzip)}${e.note}`);
}

const loaderGzip = results[0].gzip;
const lazyGzip = results[1].gzip + extras.reduce((n, e) => n + e.gzip, 0);
const totalGzip = loaderGzip + lazyGzip;

console.log(`\n  On page load          ${kb(loaderGzip)} gzipped  (loader only)`);
console.log(`  On first hover        ${kb(lazyGzip)} gzipped  (core + profiles + 2 matcaps)`);
console.log(`  Total added weight    ${kb(totalGzip)} gzipped  / ${BUDGET_KB} KB budget`);

writeFileSync(join(OUT_DIR, 'build-report.json'), JSON.stringify({
  generated: new Date().toISOString(),
  bundles: results,
  extras,
  gzip: { loader: loaderGzip, lazy: lazyGzip, total: totalGzip },
  budgetKb: BUDGET_KB,
}, null, 2));

if (totalGzip > BUDGET_KB * 1024) {
  console.error(`\n  Over budget by ${kb(totalGzip - BUDGET_KB * 1024)}.\n`);
  process.exit(1);
}
console.log(`  ${kb(BUDGET_KB * 1024 - totalGzip)} under budget.\n`);
