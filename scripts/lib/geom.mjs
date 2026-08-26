// 2D polygon utilities. Pure functions, no DXF knowledge, no three.js.
// Points are [x, y] pairs. Loops are arrays of points, implicitly closed
// (the first point is NOT repeated at the end).

export const TAU = Math.PI * 2;

export function dist2(a, b) {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return dx * dx + dy * dy;
}

/** Signed area. Positive = counter-clockwise, negative = clockwise. */
export function signedArea(loop) {
  let s = 0;
  for (let i = 0, n = loop.length; i < n; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % n];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

export function area(loop) {
  return Math.abs(signedArea(loop));
}

export function perimeter(loop) {
  let p = 0;
  for (let i = 0, n = loop.length; i < n; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % n];
    p += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return p;
}

export function bbox(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

export function bboxOfLoops(loops) {
  return bbox(loops.flat());
}

export function centroid(loop) {
  // Area-weighted centroid, falling back to the vertex average for
  // degenerate (zero-area) loops.
  const a = signedArea(loop);
  if (Math.abs(a) < 1e-12) {
    let sx = 0, sy = 0;
    for (const p of loop) { sx += p[0]; sy += p[1]; }
    return [sx / loop.length, sy / loop.length];
  }
  let cx = 0, cy = 0;
  for (let i = 0, n = loop.length; i < n; i++) {
    const p = loop[i];
    const q = loop[(i + 1) % n];
    const cross = p[0] * q[1] - q[0] * p[1];
    cx += (p[0] + q[0]) * cross;
    cy += (p[1] + q[1]) * cross;
  }
  return [cx / (6 * a), cy / (6 * a)];
}

/** Ray-casting point-in-polygon. Boundary cases are not guaranteed. */
export function pointInLoop(pt, loop) {
  const x = pt[0];
  const y = pt[1];
  let inside = false;
  for (let i = 0, n = loop.length, j = n - 1; i < n; j = i++) {
    const xi = loop[i][0], yi = loop[i][1];
    const xj = loop[j][0], yj = loop[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * True when `inner` sits inside `outer`. Tests a handful of representative
 * points rather than one, so a single vertex landing exactly on a shared
 * edge cannot flip the answer.
 */
export function loopInsideLoop(inner, outer) {
  const samples = [centroid(inner)];
  const step = Math.max(1, Math.floor(inner.length / 8));
  for (let i = 0; i < inner.length; i += step) {
    const a = inner[i];
    const b = inner[(i + 1) % inner.length];
    samples.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  }
  let hits = 0;
  for (const s of samples) if (pointInLoop(s, outer)) hits++;
  return hits > samples.length / 2;
}

export function ensureWinding(loop, wantCCW) {
  const ccw = signedArea(loop) > 0;
  return ccw === wantCCW ? loop : loop.slice().reverse();
}

/** Collapse consecutive points closer together than `eps`. */
export function weldLoop(loop, eps) {
  const eps2 = eps * eps;
  const out = [];
  for (const p of loop) {
    if (out.length === 0 || dist2(out[out.length - 1], p) > eps2) out.push(p);
  }
  // The loop is implicitly closed, so the last point must also clear the first.
  while (out.length > 2 && dist2(out[0], out[out.length - 1]) <= eps2) out.pop();
  return out;
}

/** Drop vertices that are collinear with their neighbours within `eps`. */
export function dropCollinear(loop, eps) {
  if (loop.length < 4) return loop;
  const out = [];
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const prev = loop[(i - 1 + n) % n];
    const cur = loop[i];
    const next = loop[(i + 1) % n];
    const ax = cur[0] - prev[0], ay = cur[1] - prev[1];
    const bx = next[0] - cur[0], by = next[1] - cur[1];
    const cross = Math.abs(ax * by - ay * bx);
    const len = Math.hypot(ax, ay) + Math.hypot(bx, by);
    if (len === 0 || cross / len > eps) out.push(cur);
  }
  return out.length >= 3 ? out : loop;
}

/** Ramer-Douglas-Peucker on an open polyline, iteratively to avoid deep recursion. */
function rdpOpen(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [lo, hi] = stack.pop();
    if (hi - lo < 2) continue;
    const first = pts[lo];
    const last = pts[hi];
    const dx = last[0] - first[0];
    const dy = last[1] - first[1];
    const segLen = Math.hypot(dx, dy);
    let maxD = -1;
    let idx = -1;
    for (let i = lo + 1; i < hi; i++) {
      const p = pts[i];
      let d;
      if (segLen === 0) {
        d = Math.hypot(p[0] - first[0], p[1] - first[1]);
      } else {
        d = Math.abs(dy * p[0] - dx * p[1] + last[0] * first[1] - last[1] * first[0]) / segLen;
      }
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol && idx > lo) {
      keep[idx] = 1;
      stack.push([lo, idx], [idx, hi]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

/**
 * RDP on a closed loop. The loop is split at its two most distant vertices so
 * simplification cannot shave off the extremes of the profile, which is what
 * keeps a simplified cross-section registered against the flat drawing.
 */
export function simplifyLoop(loop, tol) {
  if (loop.length < 5) return loop;
  const c = centroid(loop);
  let iA = 0;
  let best = -1;
  for (let i = 0; i < loop.length; i++) {
    const d = dist2(loop[i], c);
    if (d > best) { best = d; iA = i; }
  }
  let iB = 0;
  best = -1;
  for (let i = 0; i < loop.length; i++) {
    const d = dist2(loop[i], loop[iA]);
    if (d > best) { best = d; iB = i; }
  }
  if (iA === iB) return loop;
  const lo = Math.min(iA, iB);
  const hi = Math.max(iA, iB);
  const arc1 = loop.slice(lo, hi + 1);
  const arc2 = loop.slice(hi).concat(loop.slice(0, lo + 1));
  const s1 = rdpOpen(arc1, tol);
  const s2 = rdpOpen(arc2, tol);
  // Both arcs include the shared endpoints; drop the duplicates.
  const out = s1.slice(0, -1).concat(s2.slice(0, -1));
  return out.length >= 3 ? out : loop;
}

/** Iteratively tighten the RDP tolerance until the loop fits `maxPoints`. */
export function simplifyToBudget(loop, startTol, maxPoints) {
  let tol = startTol;
  let out = simplifyLoop(loop, tol);
  let guard = 0;
  while (out.length > maxPoints && guard++ < 40) {
    tol *= 1.5;
    out = simplifyLoop(loop, tol);
  }
  return out;
}

/** Rotate by a multiple of 90 degrees. Exact, so axis-aligned CAD stays axis-aligned. */
export function rotateQuarter(loop, quarters) {
  const q = ((quarters % 4) + 4) % 4;
  if (q === 0) return loop.map((p) => [p[0], p[1]]);
  return loop.map((p) => {
    const x = p[0];
    const y = p[1];
    if (q === 1) return [-y, x];
    if (q === 2) return [-x, -y];
    return [y, -x];
  });
}

/**
 * Nest loops by containment. Returns shapes: each an outer loop plus the holes
 * directly inside it. Loops nested inside a hole become shapes of their own,
 * which is how an island inside a wire cavity stays solid instead of punching
 * a second hole.
 */
export function nestLoops(loops) {
  const items = loops.map((loop, i) => ({ i, loop, a: area(loop), depth: 0, parent: -1 }));
  for (const item of items) {
    for (const cand of items) {
      if (cand === item || cand.a <= item.a) continue;
      if (!loopInsideLoop(item.loop, cand.loop)) continue;
      // Keep the smallest containing loop: that is the immediate parent.
      if (item.parent === -1 || cand.a < items[item.parent].a) item.parent = cand.i;
    }
  }
  for (const item of items) {
    let d = 0;
    let p = item.parent;
    const seen = new Set();
    while (p !== -1 && !seen.has(p)) { seen.add(p); d++; p = items[p].parent; }
    item.depth = d;
  }
  const shapes = [];
  for (const item of items) {
    if (item.depth % 2 !== 0) continue;
    const voids = items
      .filter((h) => h.parent === item.i && h.depth === item.depth + 1)
      .map((h) => h.loop);
    shapes.push({ outline: item.loop, voids, area: item.a });
  }
  shapes.sort((a, b) => b.area - a.area);
  return shapes;
}
