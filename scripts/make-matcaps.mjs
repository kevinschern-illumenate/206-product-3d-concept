#!/usr/bin/env node
// Writes the matcap textures in public/matcaps/. The generation itself lives
// in lib/matcap.mjs so the finish preview can reuse it without touching disk.

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { encodePng } from './lib/png.mjs';
import { SIZE, matcapNames, matcapPixels } from './lib/matcap.mjs';

const OUT_DIR = join(process.cwd(), 'public', 'matcaps');

mkdirSync(OUT_DIR, { recursive: true });
let total = 0;
const names = matcapNames();
for (const name of names) {
  const png = encodePng(SIZE, SIZE, matcapPixels(name));
  writeFileSync(join(OUT_DIR, `${name}.png`), png);
  total += png.length;
  console.log(`  ${name.padEnd(18)} ${SIZE}x${SIZE}  ${(png.length / 1024).toFixed(1)} KB`);
}
console.log(`
  ${names.length} matcaps, ${(total / 1024).toFixed(1)} KB total (one body + one endcap load per finish)
`);
