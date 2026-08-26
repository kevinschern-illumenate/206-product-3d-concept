#!/usr/bin/env node
// Renders every profile in public/profiles.json to a single contact sheet, so
// flipped normals, wrong winding and off-centre geometry are caught in one
// pass instead of one card at a time.
//
// The geometry comes from src/geometry.js — the same module the browser uses.
// Only the rasteriser is stand-in.
//
//   node scripts/qa-sheet.mjs [--cell 260] [--cols 5] [--angles]

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { buildProfileGeometries, geometryBounds } from '../src/geometry.js';
import { renderParts, blit, fillRect } from './lib/render3d.mjs';
import { drawText, textWidth } from './lib/font5x7.mjs';
import { encodePng } from './lib/png.mjs';
import { EXTRUSION } from './lib/config.mjs';

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, 'public', 'qa');

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : Number(argv[i + 1]);
};
const CELL = arg('cell', 260);
const COLS = arg('cols', 5);
// Extra rotations per profile: normals that only invert at certain angles.
const ANGLES = argv.includes('--angles');

const INK = [24, 27, 31];
const MUTED = [122, 130, 140];
const BG = [248, 249, 250];
const CARD = [255, 255, 255];
const RULE = [225, 228, 232];
const ALERT = [214, 44, 120];

const PART_COLORS = {
  body: [176, 181, 188],
  lens: [244, 246, 248],
  endcap: [112, 117, 124],
};

function main() {
  let profiles;
  try {
    profiles = JSON.parse(readFileSync(join(ROOT, 'public', 'profiles.json'), 'utf8'));
  } catch {
    console.error('public/profiles.json not found. Run `npm run profiles` first.');
    process.exit(1);
  }

  const ids = Object.keys(profiles).sort();
  if (!ids.length) {
    console.error('public/profiles.json is empty.');
    process.exit(1);
  }

  // Yaw is past 90 so the extrusion runs away from the camera and the endcap
  // ends up on the near face, which is how the product should read.
  const views = ANGLES
    ? [[145, 26], [235, 26], [325, 26], [55, 26]]
    : [[145, 26]];

  const cols = Math.min(COLS, ids.length);
  const rows = Math.ceil(ids.length / cols);
  const pad = 14;
  const labelH = 34;
  const cellW = CELL * views.length + (views.length - 1) * 4;
  const cellH = CELL + labelH;
  const headerH = 56;
  const width = cols * cellW + (cols + 1) * pad;
  const height = headerH + rows * cellH + (rows + 1) * pad;

  const sheet = { data: new Uint8ClampedArray(width * height * 4), width, height };
  fillRect(sheet, 0, 0, width, height, BG);

  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
  drawText(sheet, 'ILLUMENATE PROFILE QA', pad, 16, INK, 2);
  drawText(sheet, `${ids.length} PROFILES  ${stamp}  BODY ${EXTRUSION.bodyDepth}MM  ENDCAP ${EXTRUSION.endcapDepth}MM`, pad, 38, MUTED, 1);
  const legend = 'MAGENTA = INVERTED NORMAL   CROSSHAIR = MODEL ORIGIN';
  drawText(sheet, legend, width - pad - textWidth(legend, 1), 38, MUTED, 1);
  fillRect(sheet, 0, headerH - 6, width, 1, RULE);

  const report = [];
  let totalTris = 0;
  let totalFlipped = 0;

  ids.forEach((id, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = pad + col * (cellW + pad);
    const y = headerH + pad + row * (cellH + pad);

    fillRect(sheet, x, y, cellW, cellH, CARD);
    fillRect(sheet, x, y, cellW, 1, RULE);
    fillRect(sheet, x, y + cellH - 1, cellW, 1, RULE);
    fillRect(sheet, x, y, 1, cellH, RULE);
    fillRect(sheet, x + cellW - 1, y, 1, cellH, RULE);

    const profile = profiles[id];
    const geometries = buildProfileGeometries(profile, EXTRUSION);
    const bounds = geometryBounds(geometries);
    const parts = [
      { geometry: geometries.body, color: PART_COLORS.body },
      { geometry: geometries.lens, color: PART_COLORS.lens },
      { geometry: geometries.endcap, color: PART_COLORS.endcap },
    ].filter((p) => p.geometry);

    let flipped = 0;
    let tris = 0;
    views.forEach(([yawDeg, pitchDeg], vi) => {
      const img = renderParts(parts, {
        width: CELL,
        height: CELL,
        yaw: (yawDeg * Math.PI) / 180,
        pitch: (pitchDeg * Math.PI) / 180,
        background: [255, 255, 255, 0],
        origin: vi === 0 ? [216, 138, 60] : null,
      });
      blit(sheet, img, x + vi * (CELL + 4), y);
      flipped += img.stats.flipped;
      tris = img.stats.triangles;
    });

    const depth = bounds.max.z - bounds.min.z;
    const voidCount = (profile.voids || []).length;
    const flags = [];
    if (flipped) flags.push(`${flipped} INVERTED`);
    if (!profile.endcap) flags.push('NO ENDCAP');
    if (!profile.lens) flags.push('NO LENS');

    const ly = y + CELL + 7;
    drawText(sheet, id.toUpperCase(), x + 9, ly, INK, 1);
    const line2 = `${profile.bbox.w}X${profile.bbox.h}MM  ${voidCount} VOID  ${tris} TRI  D${depth.toFixed(2)}`;
    drawText(sheet, line2, x + 9, ly + 11, MUTED, 1);
    if (flags.length) {
      const t = flags.join(' ');
      drawText(sheet, t, x + cellW - 9 - textWidth(t, 1), ly, flipped ? ALERT : MUTED, 1);
    }

    totalTris += tris;
    totalFlipped += flipped;
    report.push({ id, tris, flipped, voids: voidCount, depth: Number(depth.toFixed(3)), endcap: !!profile.endcap });
    for (const g of Object.values(geometries)) if (g) g.dispose();
  });

  mkdirSync(OUT_DIR, { recursive: true });
  const png = encodePng(width, height, sheet.data);
  writeFileSync(join(OUT_DIR, 'contact-sheet.png'), png);
  writeFileSync(join(OUT_DIR, 'contact-sheet.json'), JSON.stringify(report, null, 2));

  const depths = report.map((r) => r.depth);
  const expected = EXTRUSION.bodyDepth + EXTRUSION.endcapDepth - EXTRUSION.endcapZOffset;
  console.log(`\n  contact sheet   ${width}x${height}  ${(png.length / 1024).toFixed(0)} KB  ->  public/qa/contact-sheet.png`);
  console.log(`  profiles        ${report.length}`);
  console.log(`  triangles       ${totalTris} total, ${Math.round(totalTris / report.length)} average`);
  console.log(`  depth range     ${Math.min(...depths).toFixed(2)} - ${Math.max(...depths).toFixed(2)} mm (expected ${expected.toFixed(2)} with endcap)`);
  const noCap = report.filter((r) => !r.endcap).map((r) => r.id);
  if (noCap.length) console.log(`  no endcap       ${noCap.join(', ')}`);
  if (totalFlipped) {
    console.error(`\n  ${totalFlipped} inverted normal(s) across ${report.filter((r) => r.flipped).length} profile(s): ${report.filter((r) => r.flipped).map((r) => r.id).join(', ')}`);
    process.exit(1);
  }
  console.log(`  normals         all outward\n`);
}

main();
