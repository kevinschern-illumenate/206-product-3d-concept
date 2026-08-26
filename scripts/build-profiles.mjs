#!/usr/bin/env node
// DXF -> public/profiles.json + public/thumbs/*.svg
//
// Runs offline at build time, never in the browser. Every profile in cad/ is
// expected to convert with no manual intervention; anything that cannot is
// reported by filename and reason, and does not silently produce broken
// geometry.
//
//   node scripts/build-profiles.mjs [--fail-fast] [--quiet] [--only ILM-A100]

import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import DxfParser from 'dxf-parser';

import {
  TUNING, EXTRUSION, UNIT_SCALE, UNIT_NAMES, layerRole,
} from './lib/config.mjs';
import { entityToPath, stitchLoops, IGNORED_TYPES } from './lib/dxf.mjs';
import {
  area, bbox, centroid, ensureWinding, nestLoops, rotateQuarter,
  simplifyToBudget, dropCollinear, weldLoop,
} from './lib/geom.mjs';
import { profileToSvg, profileLoops } from './lib/svg.mjs';

const ROOT = process.cwd();
const CAD_DIR = join(ROOT, 'cad');
const OUT_DIR = join(ROOT, 'public');
const THUMB_DIR = join(OUT_DIR, 'thumbs');

const argv = process.argv.slice(2);
const FAIL_FAST = argv.includes('--fail-fast');
const QUIET = argv.includes('--quiet');
const ONLY = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null;

class ProfileError extends Error {}

const log = (...a) => { if (!QUIET) console.log(...a); };

// ------------------------------------------------------------------- input --

function loadMeta() {
  try {
    return JSON.parse(readFileSync(join(CAD_DIR, 'profiles.meta.json'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`cad/profiles.meta.json is not valid JSON: ${err.message}`);
    }
    return {};
  }
}

/** "ILM-A100" -> "A100 Channel"; only used when meta has no name. */
function prettyName(id) {
  const stripped = id.replace(/^ILM[-_]?/i, '').replace(/[-_]+/g, ' ').trim();
  return stripped ? `${stripped} Channel` : id;
}

// ---------------------------------------------------------------- pipeline --

/** Group entities by layer role, tessellating each into paths. */
function collectPaths(dxf, tol) {
  const byRole = { body: [], lens: [], void: [], endcap: [], endcapVoid: [] };
  const unknownLayers = new Map();
  const skippedTypes = new Map();

  for (const entity of dxf.entities || []) {
    const role = layerRole(entity.layer);
    if (!role) {
      const key = entity.layer ?? '(no layer)';
      if (!IGNORED_TYPES.has(entity.type)) {
        unknownLayers.set(key, (unknownLayers.get(key) || 0) + 1);
      }
      continue;
    }
    if (IGNORED_TYPES.has(entity.type)) continue;
    const path = entityToPath(entity, tol);
    if (!path) {
      skippedTypes.set(entity.type, (skippedTypes.get(entity.type) || 0) + 1);
      continue;
    }
    byRole[role].push(path);
  }
  return { byRole, unknownLayers, skippedTypes };
}

function loopsForRole(paths, role, id, eps) {
  const { loops, openChains } = stitchLoops(paths, eps);
  if (openChains.length) {
    const worst = openChains.reduce((a, c) => (c.length > a.length ? c : a), openChains[0]);
    const gap = Math.hypot(
      worst[0][0] - worst[worst.length - 1][0],
      worst[0][1] - worst[worst.length - 1][1],
    );
    // Only offer the tolerance workaround for gaps small enough to plausibly
    // be a rounding artefact. A centimetre-wide gap is a missing edge.
    const fix = gap <= 1
      ? `Close the contour in CAD, or raise TUNING.weldEpsilon above ${gap.toFixed(3)}mm if it is a rounding artefact.`
      : 'That is too wide to be a tolerance problem — the contour is missing an edge. Close it in CAD.';
    throw new ProfileError(
      `layer "${role}" has ${openChains.length} open contour(s) that do not close. ` +
      `Largest is ${worst.length} points with a ${gap.toFixed(3)}mm gap between its ends ` +
      `near (${worst[0][0].toFixed(2)}, ${worst[0][1].toFixed(2)}). ${fix}`,
    );
  }
  return loops;
}

/** Scale, drop noise, simplify. Returns loops in millimetres. */
function conditionLoops(loops, scaleToMm) {
  const out = [];
  for (const loop of loops) {
    const scaled = scaleToMm === 1 ? loop : loop.map((p) => [p[0] * scaleToMm, p[1] * scaleToMm]);
    const welded = weldLoop(scaled, TUNING.weldEpsilon);
    if (welded.length < 3) continue;
    if (area(welded) < TUNING.minLoopArea) continue;
    const simplified = simplifyToBudget(welded, TUNING.simplifyTolerance, TUNING.maxPointsPerLoop);
    const cleaned = dropCollinear(simplified, TUNING.weldEpsilon);
    if (cleaned.length >= 3) out.push(cleaned);
  }
  return out;
}

/**
 * Direction the lens emits, as an angle in radians.
 *
 * Taken from the lens's own principal axis rather than a centroid-to-centroid
 * vector: the lens is wide and thin, so the direction perpendicular to its
 * long axis is the emission direction, and that stays correct on asymmetric
 * profiles where the body centroid is nowhere near the middle.
 */
function lensDirection(lensLoop, bodyCentroid) {
  // Length-weighted covariance, so vertex clustering on filleted corners
  // cannot bias the axis.
  const c = centroid(lensLoop);
  let sxx = 0, syy = 0, sxy = 0, total = 0;
  for (let i = 0, n = lensLoop.length; i < n; i++) {
    const a = lensLoop[i];
    const b = lensLoop[(i + 1) % n];
    const mx = (a[0] + b[0]) / 2 - c[0];
    const my = (a[1] + b[1]) / 2 - c[1];
    const w = Math.hypot(b[0] - a[0], b[1] - a[1]);
    sxx += mx * mx * w; syy += my * my * w; sxy += mx * my * w; total += w;
  }
  if (total === 0) return null;
  sxx /= total; syy /= total; sxy /= total;
  // Major eigenvector of the 2x2 covariance matrix.
  const major = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  // Emission is perpendicular to the lens's long axis.
  let nx = -Math.sin(major);
  let ny = Math.cos(major);
  // Point it away from the body.
  const vx = c[0] - bodyCentroid[0];
  const vy = c[1] - bodyCentroid[1];
  if (nx * vx + ny * vy < 0) { nx = -nx; ny = -ny; }
  return Math.atan2(ny, nx);
}

function convertFile(file, meta) {
  const id = basename(file, extname(file));
  const raw = readFileSync(join(CAD_DIR, file), 'utf8');

  let dxf;
  try {
    dxf = new DxfParser().parseSync(raw);
  } catch (err) {
    throw new ProfileError(`DXF could not be parsed: ${err.message}`);
  }
  if (!dxf || !dxf.entities) throw new ProfileError('DXF contains no ENTITIES section.');

  const insunits = dxf.header?.['$INSUNITS'] ?? 4;
  const scaleToMm = UNIT_SCALE[insunits];
  if (scaleToMm === undefined) {
    throw new ProfileError(`unrecognised $INSUNITS value ${insunits}. Set the drawing units in CAD.`);
  }
  // Tessellation runs in drawing units, so the tolerance has to be converted.
  const tol = TUNING.arcTolerance / scaleToMm;

  const { byRole, unknownLayers, skippedTypes } = collectPaths(dxf, tol);
  const epsDrawing = TUNING.weldEpsilon / scaleToMm;

  if (byRole.body.length === 0) {
    const seen = [...unknownLayers.keys()];
    throw new ProfileError(
      'no geometry on the body layer. Expected a layer named "profile" (or ILM-BODY). ' +
      (seen.length ? `Layers found with geometry: ${seen.map((s) => `"${s}"`).join(', ')}.` : 'The file has no drawable entities.'),
    );
  }

  const bodyLoops = conditionLoops(loopsForRole(byRole.body, 'profile', id, epsDrawing), scaleToMm);
  const explicitVoids = conditionLoops(loopsForRole(byRole.void, 'void', id, epsDrawing), scaleToMm);
  const lensLoops = conditionLoops(loopsForRole(byRole.lens, 'lens', id, epsDrawing), scaleToMm);
  const endcapLoops = conditionLoops(loopsForRole(byRole.endcap, 'ec', id, epsDrawing), scaleToMm);
  const endcapVoidLoops = conditionLoops(loopsForRole(byRole.endcapVoid, 'ec void', id, epsDrawing), scaleToMm);

  if (bodyLoops.length === 0) {
    throw new ProfileError('the body layer has entities but no closed contour survived cleanup.');
  }

  // Voids are derived from nesting: any loop on the body layer that sits
  // inside another one is a cutout. An explicit void layer just joins the pool.
  const bodyShapes = nestLoops([...bodyLoops, ...explicitVoids]);
  const lensShapes = nestLoops(lensLoops);
  const endcapShapes = nestLoops([...endcapLoops, ...endcapVoidLoops]);

  const warnings = [];
  if (unknownLayers.size) {
    const list = [...unknownLayers.entries()].map(([l, n]) => `"${l}" (${n})`).join(', ');
    warnings.push(`geometry on unrecognised layer(s) ignored: ${list}`);
  }
  if (skippedTypes.size) {
    const list = [...skippedTypes.entries()].map(([t, n]) => `${t} x${n}`).join(', ');
    warnings.push(`unsupported entity type(s) skipped: ${list}`);
  }
  if (lensShapes.length === 0) warnings.push('no lens layer; the profile will render as bare aluminium');
  if (endcapShapes.length === 0) warnings.push('no endcap layer; rendering with a closed front face');
  if (bodyShapes.length > 1) warnings.push(`body has ${bodyShapes.length} separate shells`);

  // ---- orientation ---------------------------------------------------------
  const bodyOuter = bodyShapes[0].outline;
  const bodyC = centroid(bodyOuter);
  const override = meta.rotate;
  let quarters = 0;
  let orientNote;
  if (Number.isInteger(override)) {
    quarters = override;
    orientNote = `rotate override (${override * 90} deg)`;
  } else if (lensShapes.length) {
    const dir = lensDirection(lensShapes[0].outline, bodyC);
    if (dir === null) {
      orientNote = 'as drawn (degenerate lens)';
    } else {
      const deltaDeg = ((90 - (dir * 180) / Math.PI) % 360 + 540) % 360 - 180;
      const q = Math.round(deltaDeg / 90);
      const residual = deltaDeg - q * 90;
      if (Math.abs(residual) <= TUNING.orientSnapDegrees) {
        quarters = q;
        orientNote = q === 0 ? 'already lens-up' : `rotated ${q * 90} deg to lens-up`;
      } else {
        orientNote = `left as drawn (lens ${(-deltaDeg).toFixed(0)} deg off axis)`;
      }
    }
  } else {
    orientNote = 'as drawn (no lens to orient from)';
  }

  const rot = (loop) => rotateQuarter(loop, quarters);
  const rotShape = (s) => ({ outline: rot(s.outline), voids: s.voids.map(rot) });
  const rBody = bodyShapes.map(rotShape);
  const rLens = lensShapes.map(rotShape);
  const rEndcap = endcapShapes.map(rotShape);

  // ---- centring ------------------------------------------------------------
  // One transform, derived from the body and applied to everything, so the
  // endcap cannot drift off the channel face.
  const bodyBox = bbox(rBody.flatMap((s) => s.outline));
  const dx = -(bodyBox.minX + bodyBox.maxX) / 2;
  const dy = -(bodyBox.minY + bodyBox.maxY) / 2;
  const place = (loop) => loop.map((p) => [p[0] + dx, p[1] + dy]);
  const placeShape = (s) => ({ outline: place(s.outline), voids: s.voids.map(place) });

  // ---- winding -------------------------------------------------------------
  // Outers counter-clockwise, holes clockwise. Wrong winding renders cutouts
  // as solid fill.
  const finish = (s) => {
    const p = placeShape(s);
    return {
      outline: ensureWinding(p.outline, true),
      voids: p.voids.map((v) => ensureWinding(v, false)),
    };
  };
  const fBody = rBody.map(finish);
  const fLens = rLens.map(finish);
  const fEndcap = rEndcap.map(finish);

  // ---- emit ----------------------------------------------------------------
  const P = TUNING.precision;
  const round = (loop) => loop.map((p) => [
    Number(p[0].toFixed(P)),
    Number(p[1].toFixed(P)),
  ]);

  const outBox = bbox(fBody.flatMap((s) => s.outline));
  const profile = {
    name: meta.name || prettyName(id),
    units: 'mm',
    bbox: { w: Number(outBox.w.toFixed(P)), h: Number(outBox.h.toFixed(P)) },
    body: round(fBody[0].outline),
    voids: fBody[0].voids.map(round),
    lens: fLens.length ? round(fLens[0].outline) : null,
    endcap: fEndcap.length
      ? { outline: round(fEndcap[0].outline), voids: fEndcap[0].voids.map(round) }
      : null,
  };
  if (meta.description) profile.description = meta.description;

  const extraBody = fBody.slice(1).map((s) => ({ outline: round(s.outline), voids: s.voids.map(round) }));
  const extraLens = fLens.slice(1).map((s) => ({ outline: round(s.outline), voids: s.voids.map(round) }));
  if (extraBody.length || extraLens.length) {
    profile.extraShells = {};
    if (extraBody.length) profile.extraShells.body = extraBody;
    if (extraLens.length) profile.extraShells.lens = extraLens;
  }
  if (fEndcap.length > 1) warnings.push(`endcap has ${fEndcap.length} shells; only the largest is used`);

  const pointCount = profileLoops(profile, { includeEndcap: true }).reduce((n, l) => n + l.length, 0);

  return {
    id,
    profile,
    warnings,
    stats: {
      units: UNIT_NAMES[insunits] || `code ${insunits}`,
      entities: dxf.entities.length,
      loops: bodyShapes.length + lensShapes.length + endcapShapes.length,
      voids: profile.voids.length,
      points: pointCount,
      orient: orientNote,
    },
  };
}

// -------------------------------------------------------------------- main --

function main() {
  let files;
  try {
    files = readdirSync(CAD_DIR).filter((f) => extname(f).toLowerCase() === '.dxf').sort();
  } catch (err) {
    if (err.code === 'ENOENT') {
      console.error(`cad/ does not exist. Create it and add DXF cross-sections, one per profile.`);
      process.exit(1);
    }
    throw err;
  }

  const dwgs = readdirSync(CAD_DIR).filter((f) => extname(f).toLowerCase() === '.dwg');
  if (dwgs.length) {
    console.warn(
      `\n  ${dwgs.length} .dwg file(s) in cad/ were ignored. DWG is a binary format ` +
      `this pipeline cannot read - export them as DXF (2013 ASCII) from AutoCAD.\n`,
    );
  }

  if (!files.length) {
    console.error('cad/ contains no .dxf files. Nothing to build.');
    process.exit(1);
  }

  const meta = loadMeta();
  const profiles = {};
  const failures = [];
  const allWarnings = [];

  log(`\nBuilding ${files.length} profile(s) from cad/\n`);
  const header = `  ${'PROFILE'.padEnd(16)}${'UNITS'.padEnd(9)}${'ENTS'.padStart(5)}${'LOOPS'.padStart(7)}${'VOIDS'.padStart(7)}${'PTS'.padStart(6)}  ORIENTATION`;
  log(header);
  log(`  ${'-'.repeat(header.length - 2)}`);

  for (const file of files) {
    const id = basename(file, extname(file));
    if (ONLY && id !== ONLY) continue;
    try {
      const res = convertFile(file, meta[id] || {});
      profiles[res.id] = res.profile;
      const s = res.stats;
      log(`  ${res.id.padEnd(16)}${s.units.padEnd(9)}${String(s.entities).padStart(5)}${String(s.loops).padStart(7)}${String(s.voids).padStart(7)}${String(s.points).padStart(6)}  ${s.orient}`);
      for (const w of res.warnings) allWarnings.push(`${res.id}: ${w}`);
    } catch (err) {
      const message = err instanceof ProfileError ? err.message : `${err.stack || err.message}`;
      failures.push({ file, message });
      log(`  ${id.padEnd(16)}FAILED`);
      if (FAIL_FAST) break;
    }
  }

  const ids = Object.keys(profiles).sort();
  if (!ids.length) {
    console.error('\nNo profiles converted. Nothing written.\n');
    reportFailures(failures);
    process.exit(1);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const ordered = {};
  for (const id of ids) ordered[id] = profiles[id];

  const jsonPath = join(OUT_DIR, 'profiles.json');
  writeFileSync(jsonPath, JSON.stringify(ordered), 'utf8');

  // The manifest carries the extrusion parameters so the viewer does not
  // hard-code a depth that the pipeline also hard-codes. Named manifest.json,
  // not profiles.meta.json, so it cannot be mistaken for the hand-maintained
  // cad/profiles.meta.json that feeds the build.
  writeFileSync(
    join(OUT_DIR, 'manifest.json'),
    JSON.stringify({
      generated: new Date().toISOString(),
      count: ids.length,
      extrusion: EXTRUSION,
      ids,
    }, null, 2),
    'utf8',
  );

  rmSync(THUMB_DIR, { recursive: true, force: true });
  mkdirSync(THUMB_DIR, { recursive: true });
  for (const id of ids) {
    // The flat drawing is the channel cross-section only; overlaying the
    // endcap outline on it just muddies the read.
    const svg = profileToSvg(ordered[id], { includeEndcap: false, title: ordered[id].name });
    writeFileSync(join(THUMB_DIR, `${id}.svg`), svg, 'utf8');
  }

  const bytes = Buffer.byteLength(JSON.stringify(ordered));
  const avg = Math.round(bytes / ids.length);
  log(`\n  profiles.json   ${ids.length} profiles, ${(bytes / 1024).toFixed(1)} KB (${avg} B/profile)`);
  log(`  thumbs/         ${ids.length} SVG cross-sections`);

  if (allWarnings.length) {
    log(`\n  Warnings (${allWarnings.length}):`);
    for (const w of allWarnings) log(`    - ${w}`);
  }

  if (failures.length) {
    reportFailures(failures);
    console.error(`\n${failures.length} of ${files.length} file(s) failed. profiles.json was written with the ${ids.length} that converted.\n`);
    process.exit(1);
  }

  log(`\n  All ${ids.length} profiles converted with no manual intervention.\n`);
}

function reportFailures(failures) {
  if (!failures.length) return;
  console.error(`\n${'='.repeat(72)}\nCONVERSION FAILURES\n${'='.repeat(72)}`);
  for (const f of failures) {
    console.error(`\n  cad/${f.file}\n    ${f.message}`);
  }
}

main();
