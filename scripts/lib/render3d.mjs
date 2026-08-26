// A small software rasteriser, used only by the QA sheet.
//
// It renders the geometry produced by src/geometry.js — the same code the
// browser runs — so what lands in the contact sheet is the real extrusion,
// not a re-implementation that could be wrong in a different way.

const KEY = norm([-0.45, 0.75, 0.85]);
const FILL = norm([0.65, -0.15, 0.5]);

function norm(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/**
 * Rx(pitch) * Ry(yaw), row-major. A positive pitch tips the model's top
 * toward the camera, which is the view a spec sheet uses.
 */
function makeView(yaw, pitch) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cx = Math.cos(pitch), sx = Math.sin(pitch);
  return [
    cy, 0, sy,
    sx * sy, cx, -sx * cy,
    -cx * sy, sx, cx * cy,
  ];
}

function apply(m, x, y, z) {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ];
}

/**
 * @param {Array<{geometry:object, color:number[], name:string}>} parts
 * @returns {{data:Uint8ClampedArray,width:number,height:number,stats:object}}
 */
export function renderParts(parts, opts = {}) {
  const {
    width = 320,
    height = 320,
    yaw = (35 * Math.PI) / 180,
    pitch = (26 * Math.PI) / 180,
    supersample = 2,
    padding = 0.12,
    background = [0, 0, 0, 0],
    origin = null,   // set to a colour to mark projected world (0,0,0)
  } = opts;

  const W = width * supersample;
  const H = height * supersample;
  const view = makeView(yaw, pitch);

  // ---- gather triangles in view space -------------------------------------
  const tris = [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const part of parts) {
    const g = part.geometry;
    if (!g) continue;
    const pos = g.getAttribute('position');
    const nrm = g.getAttribute('normal');
    const index = g.getIndex();
    const count = index ? index.count : pos.count;
    for (let i = 0; i < count; i += 3) {
      const ia = index ? index.getX(i) : i;
      const ib = index ? index.getX(i + 1) : i + 1;
      const ic = index ? index.getX(i + 2) : i + 2;
      const a = apply(view, pos.getX(ia), pos.getY(ia), pos.getZ(ia));
      const b = apply(view, pos.getX(ib), pos.getY(ib), pos.getZ(ib));
      const c = apply(view, pos.getX(ic), pos.getY(ic), pos.getZ(ic));
      const n = nrm
        ? apply(view,
          (nrm.getX(ia) + nrm.getX(ib) + nrm.getX(ic)) / 3,
          (nrm.getY(ia) + nrm.getY(ib) + nrm.getY(ic)) / 3,
          (nrm.getZ(ia) + nrm.getZ(ib) + nrm.getZ(ic)) / 3)
        : null;
      tris.push({ a, b, c, n, color: part.color, matcap: part.matcap, tint: part.tint });
      for (const v of [a, b, c]) {
        if (v[0] < minX) minX = v[0];
        if (v[0] > maxX) maxX = v[0];
        if (v[1] < minY) minY = v[1];
        if (v[1] > maxY) maxY = v[1];
      }
    }
  }

  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = background[0];
    data[i * 4 + 1] = background[1];
    data[i * 4 + 2] = background[2];
    data[i * 4 + 3] = background[3] ?? 255;
  }
  const stats = { triangles: tris.length, drawn: 0, culled: 0, flipped: 0 };
  if (!tris.length) return downsample(data, W, H, supersample, stats);

  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  const scale = Math.min((W * (1 - padding)) / spanX, (H * (1 - padding)) / spanY);
  const ox = W / 2 - ((minX + maxX) / 2) * scale;
  const oy = H / 2 + ((minY + maxY) / 2) * scale;
  const toScreen = (v) => [ox + v[0] * scale, oy - v[1] * scale, v[2]];

  const zbuf = new Float32Array(W * H).fill(-Infinity);

  for (const t of tris) {
    const A = toScreen(t.a);
    const B = toScreen(t.b);
    const C = toScreen(t.c);

    // Geometric normal in view space; the camera looks down -Z, so a
    // front-facing triangle has a positive z component.
    const ux = t.b[0] - t.a[0], uy = t.b[1] - t.a[1], uz = t.b[2] - t.a[2];
    const vx = t.c[0] - t.a[0], vy = t.c[1] - t.a[1], vz = t.c[2] - t.a[2];
    const gx = uy * vz - uz * vy;
    const gy = uz * vx - ux * vz;
    const gz = ux * vy - uy * vx;
    if (gz <= 0) { stats.culled++; continue; }

    let shade = t.n ? norm(t.n) : norm([gx, gy, gz]);
    let color = t.color;
    let inverted = false;
    if (t.n && (shade[0] * gx + shade[1] * gy + shade[2] * gz) < 0) {
      // The stored normal disagrees with the winding: an inverted face.
      stats.flipped++;
      inverted = true;
      color = [255, 0, 190];
      shade = norm([gx, gy, gz]);
    }

    let r, g2, b2;
    if (t.matcap && !inverted) {
      // Same lookup the GPU does for MeshMatcapMaterial: the view-space
      // normal is the texture coordinate.
      const m = t.matcap;
      const mx = Math.min(m.width - 1, Math.max(0, Math.round((shade[0] * 0.5 + 0.5) * (m.width - 1))));
      const my = Math.min(m.height - 1, Math.max(0, Math.round((1 - (shade[1] * 0.5 + 0.5)) * (m.height - 1))));
      const k = (my * m.width + mx) * 4;
      r = m.data[k]; g2 = m.data[k + 1]; b2 = m.data[k + 2];
      if (t.tint) { r *= t.tint[0]; g2 *= t.tint[1]; b2 *= t.tint[2]; }
    } else {
      const l = 0.26
        + 0.58 * Math.max(0, shade[0] * KEY[0] + shade[1] * KEY[1] + shade[2] * KEY[2])
        + 0.22 * Math.max(0, shade[0] * FILL[0] + shade[1] * FILL[1] + shade[2] * FILL[2])
        + 0.14 * Math.pow(Math.max(0, shade[2]), 6);
      r = color[0] * l; g2 = color[1] * l; b2 = color[2] * l;
    }

    const x0 = Math.max(0, Math.floor(Math.min(A[0], B[0], C[0])));
    const x1 = Math.min(W - 1, Math.ceil(Math.max(A[0], B[0], C[0])));
    const y0 = Math.max(0, Math.floor(Math.min(A[1], B[1], C[1])));
    const y1 = Math.min(H - 1, Math.ceil(Math.max(A[1], B[1], C[1])));
    const denom = (B[1] - C[1]) * (A[0] - C[0]) + (C[0] - B[0]) * (A[1] - C[1]);
    if (Math.abs(denom) < 1e-12) continue;

    let touched = false;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5;
        const w0 = ((B[1] - C[1]) * (px - C[0]) + (C[0] - B[0]) * (py - C[1])) / denom;
        const w1 = ((C[1] - A[1]) * (px - C[0]) + (A[0] - C[0]) * (py - C[1])) / denom;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * A[2] + w1 * B[2] + w2 * C[2];
        const idx = y * W + x;
        if (z <= zbuf[idx]) continue;
        zbuf[idx] = z;
        const i = idx * 4;
        data[i] = r; data[i + 1] = g2; data[i + 2] = b2; data[i + 3] = 255;
        touched = true;
      }
    }
    if (touched) stats.drawn++;
  }

  if (origin) {
    // Mark projected world (0,0,0). The pipeline centres the body's bounding
    // box there, so a crosshair away from the body's middle means the
    // normalisation step did not do its job.
    const o = toScreen(apply(view, 0, 0, 0));
    const arm = Math.round(7 * supersample);
    for (let d = -arm; d <= arm; d++) {
      for (const [px, py] of [[o[0] + d, o[1]], [o[0], o[1] + d]]) {
        const x = Math.round(px), y = Math.round(py);
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const i = (y * W + x) * 4;
        data[i] = origin[0]; data[i + 1] = origin[1]; data[i + 2] = origin[2]; data[i + 3] = 255;
      }
    }
  }

  return downsample(data, W, H, supersample, stats);
}

function downsample(src, W, H, s, stats) {
  if (s === 1) return { data: src, width: W, height: H, stats };
  const w = W / s, h = H / s;
  const out = new Uint8ClampedArray(w * h * 4);
  const inv = 1 / (s * s);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < s; j++) {
        for (let i = 0; i < s; i++) {
          const k = ((y * s + j) * W + (x * s + i)) * 4;
          const al = src[k + 3];
          r += src[k] * al; g += src[k + 1] * al; b += src[k + 2] * al; a += al;
        }
      }
      const k = (y * w + x) * 4;
      if (a > 0) { out[k] = r / a; out[k + 1] = g / a; out[k + 2] = b / a; }
      out[k + 3] = a * inv;
    }
  }
  return { data: out, width: w, height: h, stats };
}

/** Alpha-composite `src` onto `dst` at (dx, dy). */
export function blit(dst, src, dx, dy) {
  for (let y = 0; y < src.height; y++) {
    const ty = dy + y;
    if (ty < 0 || ty >= dst.height) continue;
    for (let x = 0; x < src.width; x++) {
      const tx = dx + x;
      if (tx < 0 || tx >= dst.width) continue;
      const s = (y * src.width + x) * 4;
      const a = src.data[s + 3];
      if (!a) continue;
      const t = (ty * dst.width + tx) * 4;
      const inv = 255 - a;
      dst.data[t] = (src.data[s] * a + dst.data[t] * inv) / 255;
      dst.data[t + 1] = (src.data[s + 1] * a + dst.data[t + 1] * inv) / 255;
      dst.data[t + 2] = (src.data[s + 2] * a + dst.data[t + 2] * inv) / 255;
      dst.data[t + 3] = Math.max(dst.data[t + 3], a);
    }
  }
}

export function fillRect(target, x, y, w, h, color) {
  for (let j = y; j < y + h; j++) {
    if (j < 0 || j >= target.height) continue;
    for (let i = x; i < x + w; i++) {
      if (i < 0 || i >= target.width) continue;
      const k = (j * target.width + i) * 4;
      target.data[k] = color[0];
      target.data[k + 1] = color[1];
      target.data[k + 2] = color[2];
      target.data[k + 3] = color[3] ?? 255;
    }
  }
}
