#!/usr/bin/env node
// Generates stand-in DXF cross-sections in cad/ so the pipeline can be run and
// judged before the real 46 profiles land.
//
// These are NOT ilLumenate geometry. They are plausible LED-extrusion
// cross-sections authored with the same layer names the real drawings use
// (profile / lens / ec) and deliberately seeded with the things real CAD does
// that break naive importers:
//
//   - closed LWPOLYLINEs with bulge arcs on filleted corners
//   - bare CIRCLEs for screw channels, which must read as voids
//   - one profile drawn as loose LINE/ARC entities in shuffled order
//   - one profile with no `ec` layer at all
//   - one drawing authored in inches
//   - drawings offset far from the origin, as real CAD always is
//   - profiles drawn rotated (45 deg, 180 deg) rather than lens-up
//
// Delete this script and the files it writes once cad/ holds the real DXFs.

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const CAD_DIR = join(process.cwd(), 'cad');
const MM_PER_IN = 25.4;

// ---------------------------------------------------------------- geometry --

/** Insert a filleted corner at vertex `idx`, expressed as two verts + a bulge. */
function filletCorner(pts, idx, r) {
  const n = pts.length;
  const prev = pts[(idx - 1 + n) % n];
  const cur = pts[idx];
  const next = pts[(idx + 1) % n];
  const ux = prev.x - cur.x, uy = prev.y - cur.y;
  const vx = next.x - cur.x, vy = next.y - cur.y;
  const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
  if (lu < 1e-9 || lv < 1e-9) return null;
  const un = [ux / lu, uy / lu];
  const vn = [vx / lv, vy / lv];
  const phi = Math.acos(Math.max(-1, Math.min(1, un[0] * vn[0] + un[1] * vn[1])));
  if (!isFinite(phi) || phi < 1e-6 || Math.abs(phi - Math.PI) < 1e-6) return null;
  const trim = r / Math.tan(phi / 2);
  if (trim > lu * 0.49 || trim > lv * 0.49) return null;
  const sweep = Math.PI - phi;
  const cross = (cur.x - prev.x) * (next.y - cur.y) - (cur.y - prev.y) * (next.x - cur.x);
  const bulge = Math.tan(sweep / 4) * (cross < 0 ? -1 : 1);
  return [
    { x: cur.x + un[0] * trim, y: cur.y + un[1] * trim, bulge },
    { x: cur.x + vn[0] * trim, y: cur.y + vn[1] * trim },
  ];
}

function filletAll(pts, r, predicate) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    if (predicate && !predicate(pts[i], i)) { out.push(pts[i]); continue; }
    const f = filletCorner(pts, i, r);
    if (f) out.push(...f);
    else out.push(pts[i]);
  }
  return out;
}

const P = (x, y) => ({ x, y });

/**
 * A U-shaped extrusion cross-section with lens-retention lips, drawn with the
 * lens opening facing +Y and the base sitting on y = 0.
 */
function buildChannel(spec) {
  const { w, h, wallT, baseT, openW, lipT } = spec;
  const ci = w - 2 * wallT;           // cavity inner width
  const xo = openW / 2;               // lens opening edge
  const xi = ci / 2;                  // cavity wall
  const yl = h - lipT;                // underside of the retention lip

  let outer = [P(-w / 2, 0), P(w / 2, 0)];

  if (spec.foot) {
    // Stair-nosing style: a mounting foot off the bottom right.
    outer = [P(-w / 2, 0), P(w / 2 + spec.foot.w, 0), P(w / 2 + spec.foot.w, spec.foot.t), P(w / 2, spec.foot.t)];
  }

  outer.push(P(w / 2, spec.wing ? h - spec.wing.t : h));
  if (spec.wing) {
    outer.push(P(w / 2 + spec.wing.w, h - spec.wing.t), P(w / 2 + spec.wing.w, h));
  }
  outer.push(P(xo, h), P(xo, yl), P(xi, yl), P(xi, baseT), P(-xi, baseT), P(-xi, yl), P(-xo, yl), P(-xo, h));
  if (spec.wing) {
    outer.push(P(-w / 2 - spec.wing.w, h), P(-w / 2 - spec.wing.w, h - spec.wing.t), P(-w / 2, h - spec.wing.t));
  }
  // ...and back along the top-left to the start, which closes implicitly.
  if (!spec.wing) outer.push(P(-w / 2, h));

  if (spec.cornerR) {
    // Only fillet the outermost corners; the internal cavity stays crisp,
    // which is how these are actually extruded.
    const yTop = h;
    outer = filletAll(outer, spec.cornerR, (p) => p.y < 1e-6 || (Math.abs(p.y - yTop) < 1e-6 && Math.abs(p.x) > xo + 1e-6));
  }

  // Lens: a flanged bar that tucks under the lips and finishes flush on top.
  const ft = lipT * 0.55;
  const lens = [
    P(-xi + 0.15, yl + 0.1), P(xi - 0.15, yl + 0.1),
    P(xi - 0.15, yl + ft), P(xo - 0.1, yl + ft),
    P(xo - 0.1, h + (spec.domed ? 0 : -0.05)), P(-xo + 0.1, h + (spec.domed ? 0 : -0.05)),
    P(-xo + 0.1, yl + ft), P(-xi + 0.15, yl + ft),
  ];
  if (spec.domed) {
    // Domed lens: a single bulged span across the top.
    lens[4].bulge = -Math.tan(Math.PI / 4 / 4) * 1.2;
  }

  // Screw channels sit inside the walls as bare CIRCLEs on the profile layer.
  // They are sized to the wall they live in, not to a fixed radius.
  const circles = [];
  const voids = [];
  if (spec.screws && wallT >= 1.4) {
    const r = wallT * 0.32;
    const sx = w / 2 - wallT / 2;
    const sy = Math.max(baseT + r * 1.6, (baseT + yl) / 2);
    circles.push({ cx: -sx, cy: sy, r }, { cx: sx, cy: sy, r });
  }
  if (spec.slots) {
    // Slotted screw channels drawn as closed polylines rather than CIRCLEs,
    // so void detection cannot get away with assuming every hole is round.
    const { w: vw, h: vh, y } = spec.slots;
    for (const sx of [-(w / 2 - wallT / 2), w / 2 - wallT / 2]) {
      const v = [
        P(sx - vw / 2, y - vh / 2), P(sx + vw / 2, y - vh / 2),
        P(sx + vw / 2, y + vh / 2), P(sx - vw / 2, y + vh / 2),
      ];
      voids.push(filletAll(v, vw * 0.45, () => true));
    }
  }

  return { outer, lens, circles, voids, w, h };
}

/** Endcap: the body silhouette grown slightly, blank (no cable exit). */
function buildEndcap(body, spec) {
  const g = spec.endcapGrow ?? 0.4;
  const w = spec.w + (spec.wing ? spec.wing.w * 2 : 0) + (spec.foot ? spec.foot.w : 0);
  const x0 = spec.foot ? -spec.w / 2 - g : -w / 2 - g;
  const x1 = spec.foot ? spec.w / 2 + spec.foot.w + g : w / 2 + g;
  const pts = [P(x0, -g), P(x1, -g), P(x1, spec.h + g), P(x0, spec.h + g)];
  return filletAll(pts, Math.max(0.6, spec.cornerR || 0.6), () => true);
}

function rotate(pts, deg) {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  return pts.map((p) => ({ ...p, x: p.x * c - p.y * s, y: p.x * s + p.y * c }));
}

function translate(pts, dx, dy) {
  return pts.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy }));
}

function scale(pts, k) {
  return pts.map((p) => ({ ...p, x: p.x * k, y: p.y * k }));
}

// -------------------------------------------------------------- DXF output --

function g(code, value) {
  return `${code}\n${value}\n`;
}

function lwpolyline(pts, layer, closed = true) {
  let s = g(0, 'LWPOLYLINE') + g(8, layer) + g(100, 'AcDbEntity') + g(90, pts.length) + g(70, closed ? 1 : 0);
  for (const p of pts) {
    s += g(10, p.x.toFixed(6)) + g(20, p.y.toFixed(6));
    if (p.bulge) s += g(42, p.bulge.toFixed(6));
  }
  return s;
}

function circle(c, layer) {
  return g(0, 'CIRCLE') + g(8, layer) + g(10, c.cx.toFixed(6)) + g(20, c.cy.toFixed(6)) + g(30, '0.0') + g(40, c.r.toFixed(6));
}

function line(a, b, layer) {
  return g(0, 'LINE') + g(8, layer) +
    g(10, a.x.toFixed(6)) + g(20, a.y.toFixed(6)) + g(30, '0.0') +
    g(11, b.x.toFixed(6)) + g(21, b.y.toFixed(6)) + g(31, '0.0');
}

function arcEntity(cx, cy, r, startDeg, endDeg, layer) {
  return g(0, 'ARC') + g(8, layer) + g(10, cx.toFixed(6)) + g(20, cy.toFixed(6)) + g(30, '0.0') +
    g(40, r.toFixed(6)) + g(50, startDeg.toFixed(6)) + g(51, endDeg.toFixed(6));
}

/** Explode a closed polyline into loose LINE and ARC entities, in random order. */
function explode(pts, layer, rng) {
  const ents = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (a.bulge) {
      const theta = 4 * Math.atan(a.bulge);
      const chord = Math.hypot(b.x - a.x, b.y - a.y);
      const r = chord / (2 * Math.sin(Math.abs(theta) / 2));
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const hh = Math.sqrt(Math.max(0, r * r - (chord / 2) ** 2));
      const ux = (b.x - a.x) / chord, uy = (b.y - a.y) / chord;
      const sign = (theta > 0 ? 1 : -1) * (Math.abs(theta) > Math.PI ? -1 : 1);
      const cx = mx - uy * hh * sign, cy = my + ux * hh * sign;
      let s = (Math.atan2(a.y - cy, a.x - cx) * 180) / Math.PI;
      let e = (Math.atan2(b.y - cy, b.x - cx) * 180) / Math.PI;
      if (theta < 0) [s, e] = [e, s];   // DXF arcs always run counter-clockwise
      ents.push(arcEntity(cx, cy, r, s, e, layer));
    } else {
      ents.push(line(a, b, layer));
    }
  }
  // Shuffle, so the stitcher cannot rely on entity order.
  for (let i = ents.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [ents[i], ents[j]] = [ents[j], ents[i]];
  }
  return ents.join('');
}

function dxfDocument(entities, insunits) {
  const layers = ['profile', 'lens', 'ec'];
  let s = '';
  s += g(0, 'SECTION') + g(2, 'HEADER');
  s += g(9, '$INSUNITS') + g(70, insunits);
  s += g(9, '$ACADVER') + g(1, 'AC1015');
  s += g(0, 'ENDSEC');
  s += g(0, 'SECTION') + g(2, 'TABLES') + g(0, 'TABLE') + g(2, 'LAYER') + g(70, layers.length);
  for (const l of layers) s += g(0, 'LAYER') + g(2, l) + g(70, 0) + g(62, 7) + g(6, 'CONTINUOUS');
  s += g(0, 'ENDTAB') + g(0, 'ENDSEC');
  s += g(0, 'SECTION') + g(2, 'ENTITIES') + entities + g(0, 'ENDSEC');
  s += g(0, 'EOF');
  return s;
}

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --------------------------------------------------------------- catalogue --

const SPECS = [
  { id: 'ILM-A100', w: 17.5, h: 14.2, wallT: 2.0, baseT: 1.6, openW: 12.6, lipT: 1.4, cornerR: 0.8, screws: true, offset: [1240.5, -880.25] },
  { id: 'ILM-A110', w: 12.0, h: 7.0, wallT: 1.5, baseT: 1.2, openW: 8.8, lipT: 1.0, cornerR: 0.5, offset: [430.0, 1290.75] },
  { id: 'ILM-A120', w: 8.0, h: 5.0, wallT: 1.2, baseT: 1.0, openW: 5.6, lipT: 0.9, cornerR: 0.4, offset: [-2100.0, 660.5] },
  { id: 'ILM-A130', w: 30.0, h: 12.0, wallT: 2.2, baseT: 1.8, openW: 24.8, lipT: 1.4, cornerR: 1.0, screws: true, domed: true, offset: [980.25, 2410.0] },
  { id: 'ILM-R200', w: 24.5, h: 12.8, wallT: 2.0, baseT: 1.6, openW: 19.4, lipT: 1.3, cornerR: 0.5, screws: true, wing: { w: 5.5, t: 1.6 }, offset: [3300.0, -1450.5] },
  { id: 'ILM-R210', w: 22.0, h: 20.0, wallT: 2.4, baseT: 1.8, openW: 16.6, lipT: 1.3, cornerR: 0.4, screws: true, wing: { w: 9.0, t: 1.2 }, endcap: false, offset: [-750.5, -3120.0] },
  { id: 'ILM-R220', w: 20.0, h: 25.0, wallT: 2.2, baseT: 2.0, openW: 15.0, lipT: 1.4, cornerR: 0.6, slots: { w: 1.3, h: 9.0, y: 12.0 }, offset: [1875.0, 940.0] },
  { id: 'ILM-C300', w: 16.0, h: 16.0, wallT: 2.0, baseT: 1.6, openW: 11.4, lipT: 1.2, cornerR: 0.6, screws: true, drawRotation: 45, offset: [620.0, 1780.5] },
  { id: 'ILM-C310', w: 26.0, h: 22.0, wallT: 2.4, baseT: 1.8, openW: 19.0, lipT: 1.4, cornerR: 0.8, screws: true, drawRotation: 45, offset: [-1990.75, 240.0] },
  { id: 'ILM-V400', w: 34.0, h: 18.0, wallT: 2.4, baseT: 1.8, openW: 26.0, lipT: 1.5, cornerR: 1.0, screws: true, foot: { w: 10.0, t: 2.2 }, offset: [2450.5, 3300.0] },
  { id: 'ILM-P500', w: 60.0, h: 35.0, wallT: 3.0, baseT: 2.4, openW: 50.0, lipT: 1.8, cornerR: 1.6, screws: true, domed: true, offset: [-3400.0, -2200.25] },
  { id: 'ILM-F600', w: 28.0, h: 14.0, wallT: 3.2, baseT: 2.6, openW: 18.0, lipT: 2.0, cornerR: 1.2, screws: true, wing: { w: 6.0, t: 2.4 }, explode: true, offset: [770.0, -2680.5] },
  { id: 'ILM-S700', w: 20.0, h: 15.0, wallT: 2.2, baseT: 1.8, openW: 13.0, lipT: 1.3, cornerR: 0.6, screws: true, foot: { w: 14.0, t: 2.4 }, offset: [-1120.0, 3050.0] },
  { id: 'ILM-W900', w: 26.0, h: 16.0, wallT: 2.2, baseT: 1.8, openW: 20.0, lipT: 1.4, cornerR: 0.8, screws: true, drawRotation: 180, units: 'in', offset: [55.5, -31.25] },
];

mkdirSync(CAD_DIR, { recursive: true });
const rng = mulberry32(20260826);

for (const spec of SPECS) {
  const body = buildChannel(spec);
  const wantEndcap = spec.endcap !== false;
  const endcap = wantEndcap ? buildEndcap(body, spec) : null;

  const prep = (pts) => {
    let out = pts;
    if (spec.drawRotation) out = rotate(out, spec.drawRotation);
    if (spec.units === 'in') out = scale(out, 1 / MM_PER_IN);
    return translate(out, spec.offset[0], spec.offset[1]);
  };
  const prepCircle = (c) => {
    const [p] = prep([P(c.cx, c.cy)]);
    return { cx: p.x, cy: p.y, r: spec.units === 'in' ? c.r / MM_PER_IN : c.r };
  };

  let ents = '';
  const outerPts = prep(body.outer);
  ents += spec.explode ? explode(outerPts, 'profile', rng) : lwpolyline(outerPts, 'profile');
  for (const c of body.circles) ents += circle(prepCircle(c), 'profile');
  for (const v of body.voids) ents += lwpolyline(prep(v), 'profile');
  ents += lwpolyline(prep(body.lens), 'lens');
  if (endcap) ents += lwpolyline(prep(endcap), 'ec');

  const text = dxfDocument(ents, spec.units === 'in' ? 1 : 4);
  writeFileSync(join(CAD_DIR, `${spec.id}.dxf`), text, 'utf8');
  const notes = [
    spec.explode ? 'loose LINE/ARC' : 'LWPOLYLINE+bulge',
    body.circles.length || body.voids.length
      ? `${body.circles.length + body.voids.length} voids (${body.circles.length ? 'circle' : ''}${body.circles.length && body.voids.length ? '+' : ''}${body.voids.length ? 'polyline' : ''})`
      : 'no voids',
    endcap ? 'ec' : 'NO ec layer',
    spec.units === 'in' ? 'inches' : 'mm',
    spec.drawRotation ? `drawn ${spec.drawRotation} deg off` : 'lens up',
  ];
  console.log(`  ${spec.id.padEnd(10)} ${String(text.length).padStart(6)} B  ${notes.join(', ')}`);
}

console.log(`\nWrote ${SPECS.length} fixture DXFs to cad/`);
