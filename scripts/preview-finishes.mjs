#!/usr/bin/env node
// Renders one profile in every finish, at real thumbnail size next to a
// blown-up version, so "does anodised aluminium read as anodised aluminium at
// 300px" can be answered by looking rather than by guessing.
//
//   node scripts/preview-finishes.mjs [--profile ILM-A100]

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { buildProfileGeometries } from '../src/geometry.js';
import { renderParts, blit, fillRect } from './lib/render3d.mjs';
import { drawText, textWidth } from './lib/font5x7.mjs';
import { encodePng } from './lib/png.mjs';
import { EXTRUSION } from './lib/config.mjs';
import { SIZE, matcapPixels } from './lib/matcap.mjs';

const ROOT = process.cwd();
const argv = process.argv.slice(2);
const ID = argv.includes('--profile') ? argv[argv.indexOf('--profile') + 1] : 'ILM-A100';

const FINISHES = [
  { label: 'ANODIZED SILVER', body: 'anodized-silver', endcap: 'endcap-grey' },
  { label: 'BRONZE', body: 'bronze', endcap: 'endcap-bronze' },
  { label: 'BLACK POWDER COAT', body: 'powder-black', endcap: 'endcap-black' },
  { label: 'WHITE POWDER COAT', body: 'powder-white', endcap: 'endcap-white' },
];

const LENS = [242, 244, 246];
const BIG = 300;
const SMALL = 132;

const profiles = JSON.parse(readFileSync(join(ROOT, 'public', 'profiles.json'), 'utf8'));
const profile = profiles[ID];
if (!profile) {
  console.error(`${ID} is not in public/profiles.json`);
  process.exit(1);
}

const cache = new Map();
const matcap = (name) => {
  if (!cache.has(name)) cache.set(name, { data: matcapPixels(name), width: SIZE, height: SIZE });
  return cache.get(name);
};

const geometries = buildProfileGeometries(profile, EXTRUSION);

const pad = 16;
const labelH = 16;
const cellW = BIG + SMALL + 12;
const cellH = BIG + labelH;
const width = 2 * cellW + 3 * pad;
const height = 44 + 2 * cellH + 3 * pad;
const sheet = { data: new Uint8ClampedArray(width * height * 4), width, height };
fillRect(sheet, 0, 0, width, height, [250, 250, 251]);

drawText(sheet, `FINISH PREVIEW  ${ID}`, pad, 14, [24, 27, 31], 2);
drawText(sheet, `${BIG}PX AND ${SMALL}PX  MATCAP SHADING  ${profile.bbox.w}X${profile.bbox.h}MM`, pad, 32, [122, 130, 140], 1);

FINISHES.forEach((f, i) => {
  const x = pad + (i % 2) * (cellW + pad);
  const y = 44 + pad + Math.floor(i / 2) * (cellH + pad);
  fillRect(sheet, x, y, cellW, cellH, [255, 255, 255]);

  const parts = [
    { geometry: geometries.body, matcap: matcap(f.body) },
    { geometry: geometries.lens, color: LENS },
    { geometry: geometries.endcap, matcap: matcap(f.endcap) },
  ].filter((p) => p.geometry);

  const opts = { yaw: (145 * Math.PI) / 180, pitch: (26 * Math.PI) / 180, background: [255, 255, 255, 0] };
  blit(sheet, renderParts(parts, { ...opts, width: BIG, height: BIG }), x, y);
  blit(sheet, renderParts(parts, { ...opts, width: SMALL, height: SMALL }), x + BIG + 8, y + (BIG - SMALL) / 2);

  drawText(sheet, f.label, x + 8, y + BIG + 3, [24, 27, 31], 1);
  const sub = `${f.body} / ${f.endcap}`.toUpperCase();
  drawText(sheet, sub, x + cellW - 8 - textWidth(sub, 1), y + BIG + 3, [150, 156, 164], 1);
});

mkdirSync(join(ROOT, 'public', 'qa'), { recursive: true });
const out = join(ROOT, 'public', 'qa', 'finish-preview.png');
writeFileSync(out, encodePng(width, height, sheet.data));
console.log(`\n  ${width}x${height}  ->  public/qa/finish-preview.png\n`);
