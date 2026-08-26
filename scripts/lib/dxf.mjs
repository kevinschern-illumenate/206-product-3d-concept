// DXF entity -> polyline conversion, and loose-segment stitching.
//
// Real extrusion cross-sections come out of AutoCAD as a mix of closed
// LWPOLYLINEs (with bulges for every filleted corner), loose LINE/ARC pairs,
// bare CIRCLEs for screw bosses, and the occasional SPLINE. All of it has to
// land as closed point loops without anyone opening AutoCAD.

import { dist2, weldLoop } from './geom.mjs';

/** Angular step that keeps the chord within `tol` of the true arc. */
function arcSteps(radius, sweep, tol) {
  const r = Math.abs(radius);
  if (!(r > 0)) return 1;
  const ratio = Math.max(-1, Math.min(1, 1 - tol / r));
  const maxStep = 2 * Math.acos(ratio);
  if (!isFinite(maxStep) || maxStep <= 1e-6) return 64;
  return Math.max(2, Math.min(256, Math.ceil(Math.abs(sweep) / maxStep)));
}

function arcPoints(cx, cy, r, a0, a1, tol, includeLast) {
  const sweep = a1 - a0;
  const n = arcSteps(r, sweep, tol);
  const pts = [];
  const last = includeLast ? n : n - 1;
  for (let i = 0; i <= last; i++) {
    const t = a0 + (sweep * i) / n;
    pts.push([cx + Math.cos(t) * r, cy + Math.sin(t) * r]);
  }
  return pts;
}

/**
 * Expand a polyline bulge into arc points. `bulge` is tan(theta/4) of the
 * included angle, signed: positive is counter-clockwise.
 * Returns the points strictly between `a` and `b`.
 */
function bulgePoints(a, b, bulge, tol) {
  if (!bulge || Math.abs(bulge) < 1e-9) return [];
  const theta = 4 * Math.atan(bulge);
  const chord = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (chord < 1e-12) return [];
  const r = chord / (2 * Math.sin(Math.abs(theta) / 2));
  // Centre sits off the chord midpoint along the perpendicular.
  const mx = (a[0] + b[0]) / 2;
  const my = (a[1] + b[1]) / 2;
  const h = Math.sqrt(Math.max(0, r * r - (chord / 2) * (chord / 2)));
  const ux = (b[0] - a[0]) / chord;
  const uy = (b[1] - a[1]) / chord;
  // Perpendicular direction; sign flips for major arcs and for CW bulges.
  const sign = (theta > 0 ? 1 : -1) * (Math.abs(theta) > Math.PI ? -1 : 1);
  const cx = mx - uy * h * sign;
  const cy = my + ux * h * sign;
  let a0 = Math.atan2(a[1] - cy, a[0] - cx);
  let a1 = a0 + theta;
  const pts = arcPoints(cx, cy, r, a0, a1, tol, false);
  return pts.slice(1);
}

function xy(v) {
  return [Number(v.x) || 0, Number(v.y) || 0];
}

/** Evaluate a NURBS curve with de Boor's algorithm. */
function nurbsPoint(degree, ctrl, knots, weights, t) {
  let k = degree;
  while (k < knots.length - degree - 2 && t >= knots[k + 1]) k++;
  const d = [];
  for (let j = 0; j <= degree; j++) {
    const i = k - degree + j;
    const w = weights ? weights[i] : 1;
    d.push([ctrl[i][0] * w, ctrl[i][1] * w, w]);
  }
  for (let r = 1; r <= degree; r++) {
    for (let j = degree; j >= r; j--) {
      const i = k - degree + j;
      const den = knots[i + degree - r + 1] - knots[i];
      const alpha = den === 0 ? 0 : (t - knots[i]) / den;
      d[j] = [
        d[j - 1][0] * (1 - alpha) + d[j][0] * alpha,
        d[j - 1][1] * (1 - alpha) + d[j][1] * alpha,
        d[j - 1][2] * (1 - alpha) + d[j][2] * alpha,
      ];
    }
  }
  const p = d[degree];
  return p[2] === 0 ? [p[0], p[1]] : [p[0] / p[2], p[1] / p[2]];
}

function splinePoints(entity, tol) {
  const ctrl = (entity.controlPoints || []).map(xy);
  const fit = (entity.fitPoints || []).map(xy);
  if (ctrl.length < 2) return fit.length >= 2 ? { points: fit, closed: !!entity.closed } : null;
  const degree = entity.degreeOfSplineCurve || entity.degree || 3;
  let knots = entity.knotValues || entity.knots;
  if (!knots || knots.length !== ctrl.length + degree + 1) {
    // Synthesise a clamped uniform knot vector when the file omits one.
    knots = [];
    const n = ctrl.length - 1;
    for (let i = 0; i <= n + degree + 1; i++) {
      if (i <= degree) knots.push(0);
      else if (i >= n + 1) knots.push(n - degree + 1);
      else knots.push(i - degree);
    }
  }
  const weights = entity.weights && entity.weights.length === ctrl.length ? entity.weights : null;
  // Sample density from the control polygon length, which bounds curve length.
  let polyLen = 0;
  for (let i = 1; i < ctrl.length; i++) polyLen += Math.hypot(ctrl[i][0] - ctrl[i - 1][0], ctrl[i][1] - ctrl[i - 1][1]);
  const steps = Math.max(16, Math.min(400, Math.ceil(polyLen / Math.max(tol * 8, 1e-3))));
  const t0 = knots[degree];
  const t1 = knots[knots.length - degree - 1];
  const points = [];
  for (let i = 0; i <= steps; i++) {
    const t = t0 + ((t1 - t0) * i) / steps;
    points.push(nurbsPoint(degree, ctrl, knots, weights, Math.min(t, t1 - 1e-9)));
  }
  return { points, closed: !!entity.closed };
}

function polylinePoints(entity, tol) {
  const verts = entity.vertices || [];
  if (verts.length < 2) return null;
  const closed = !!(entity.shape || entity.closed || (entity.flags & 1));
  const points = [];
  for (let i = 0; i < verts.length; i++) {
    const cur = xy(verts[i]);
    points.push(cur);
    const isLast = i === verts.length - 1;
    if (isLast && !closed) break;
    const next = xy(verts[(i + 1) % verts.length]);
    const bulge = verts[i].bulge;
    if (bulge) points.push(...bulgePoints(cur, next, bulge, tol));
  }
  return { points, closed };
}

/**
 * Convert one DXF entity to a path.
 * Returns { points, closed } or null for entities that carry no outline.
 */
export function entityToPath(entity, tol) {
  switch (entity.type) {
    case 'LINE': {
      const v = entity.vertices || [];
      if (v.length < 2) return null;
      return { points: [xy(v[0]), xy(v[1])], closed: false };
    }
    case 'LWPOLYLINE':
    case 'POLYLINE':
      return polylinePoints(entity, tol);
    case 'CIRCLE': {
      const c = xy(entity.center || {});
      const r = Number(entity.radius) || 0;
      if (r <= 0) return null;
      return { points: arcPoints(c[0], c[1], r, 0, Math.PI * 2, tol, false), closed: true };
    }
    case 'ARC': {
      const c = xy(entity.center || {});
      const r = Number(entity.radius) || 0;
      if (r <= 0) return null;
      let a0 = Number(entity.startAngle) || 0;
      let a1 = Number(entity.endAngle) || 0;
      // dxf-parser reports radians; guard against a degrees-shaped value.
      if (Math.abs(a0) > Math.PI * 2 + 0.01 || Math.abs(a1) > Math.PI * 2 + 0.01) {
        a0 = (a0 * Math.PI) / 180;
        a1 = (a1 * Math.PI) / 180;
      }
      while (a1 <= a0) a1 += Math.PI * 2;
      return { points: arcPoints(c[0], c[1], r, a0, a1, tol, true), closed: false };
    }
    case 'ELLIPSE': {
      const c = xy(entity.center || {});
      const maj = xy(entity.majorAxisEndPoint || {});
      const rMaj = Math.hypot(maj[0], maj[1]);
      if (rMaj <= 0) return null;
      const ratio = Number(entity.axisRatio) || 1;
      const rot = Math.atan2(maj[1], maj[0]);
      let a0 = Number(entity.startAngle) || 0;
      let a1 = entity.endAngle === undefined ? Math.PI * 2 : Number(entity.endAngle);
      const full = Math.abs(a1 - a0 - Math.PI * 2) < 1e-6 || Math.abs(a1 - a0) < 1e-9;
      if (full) { a0 = 0; a1 = Math.PI * 2; }
      while (a1 <= a0) a1 += Math.PI * 2;
      const n = arcSteps(rMaj, a1 - a0, tol);
      const points = [];
      const lastIdx = full ? n - 1 : n;
      for (let i = 0; i <= lastIdx; i++) {
        const t = a0 + ((a1 - a0) * i) / n;
        const x = Math.cos(t) * rMaj;
        const y = Math.sin(t) * rMaj * ratio;
        points.push([c[0] + x * Math.cos(rot) - y * Math.sin(rot), c[1] + x * Math.sin(rot) + y * Math.cos(rot)]);
      }
      return { points, closed: full };
    }
    case 'SPLINE':
      return splinePoints(entity, tol);
    default:
      return null;
  }
}

/** Entity types that carry no outline but are common enough to be worth naming. */
export const IGNORED_TYPES = new Set([
  'TEXT', 'MTEXT', 'DIMENSION', 'LEADER', 'MULTILEADER', 'HATCH',
  'POINT', 'INSERT', 'ATTDEF', 'ATTRIB', 'SOLID', 'VIEWPORT', 'XLINE', 'RAY',
]);

/**
 * Stitch loose paths into closed loops by welding endpoints within `eps`.
 * Returns { loops, openChains } — open chains are a hard error upstream,
 * because an open loop silently extrudes into broken geometry.
 */
export function stitchLoops(paths, eps) {
  const loops = [];
  const open = [];
  for (const p of paths) {
    const pts = p.points;
    if (!pts || pts.length < 2) continue;
    if (p.closed) {
      const welded = weldLoop(pts, eps);
      if (welded.length >= 3) loops.push(welded);
      continue;
    }
    // A path whose ends already meet is closed in everything but the flag.
    if (pts.length >= 4 && dist2(pts[0], pts[pts.length - 1]) <= eps * eps) {
      const welded = weldLoop(pts, eps);
      if (welded.length >= 3) loops.push(welded);
      continue;
    }
    open.push(pts.slice());
  }

  const eps2 = eps * eps;
  const used = new Uint8Array(open.length);
  const openChains = [];
  for (let i = 0; i < open.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const chain = open[i].slice();
    let grew = true;
    while (grew) {
      grew = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];
      if (dist2(head, tail) <= eps2 && chain.length >= 4) break;
      for (let j = 0; j < open.length; j++) {
        if (used[j]) continue;
        const seg = open[j];
        const s = seg[0];
        const e = seg[seg.length - 1];
        if (dist2(tail, s) <= eps2) { chain.push(...seg.slice(1)); }
        else if (dist2(tail, e) <= eps2) { chain.push(...seg.slice(0, -1).reverse()); }
        else if (dist2(head, e) <= eps2) { chain.unshift(...seg.slice(0, -1)); }
        else if (dist2(head, s) <= eps2) { chain.unshift(...seg.slice(1).reverse()); }
        else continue;
        used[j] = 1;
        grew = true;
        break;
      }
    }
    const closed = chain.length >= 4 && dist2(chain[0], chain[chain.length - 1]) <= eps2;
    if (closed) {
      const welded = weldLoop(chain, eps);
      if (welded.length >= 3) loops.push(welded);
    } else {
      openChains.push(chain);
    }
  }

  return { loops, openChains };
}
