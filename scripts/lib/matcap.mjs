// Procedural matcap generation.
//
// A matcap encodes the shading of a sphere in view space: a surface's
// view-space normal is the texture coordinate. That is why it needs no lights
// and costs a single texture fetch, which is the whole point at thumbnail
// size. Generating them here means a finish is a set of numbers someone can
// tune rather than an image someone has to go and find.

export const SIZE = 192;

const KEY = nrm([-0.32, 0.55, 0.78]);
const FILL = nrm([0.62, 0.12, 0.62]);
const BOUNCE = nrm([0.1, -0.85, 0.32]);

function nrm(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const mix = (a, b, t) => a + (b - a) * t;

/** Deterministic 1D value noise, for brush streaks. */
function hash(n) {
  const s = Math.sin(n * 127.1) * 43758.5453123;
  return s - Math.floor(s);
}
function noise1(x) {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return mix(hash(i), hash(i + 1), u);
}
function fbm(x) {
  return noise1(x) * 0.55 + noise1(x * 2.3 + 11.7) * 0.28 + noise1(x * 5.1 + 3.4) * 0.17;
}

/**
 * @param {object} f finish description
 *  base      [r,g,b] 0-1 diffuse albedo
 *  spec      specular intensity
 *  shine     specular exponent; higher = tighter highlight
 *  aniso     0-1, stretches the highlight across the brush direction
 *  brush     0-1, strength of directional streaking
 *  fresnel   edge sheen
 *  ambient   base fill
 *  tintUp / tintDown  environment gradient tints
 */
function renderMatcap(f, SIZE_ = SIZE) {
  const data = new Uint8ClampedArray(SIZE * SIZE * 4);
  const R = SIZE / 2;

  for (let py = 0; py < SIZE; py++) {
    for (let px = 0; px < SIZE; px++) {
      // Sample the unit sphere; outside the disc, clamp to the silhouette so
      // grazing angles never pick up a hard black fringe.
      let x = (px + 0.5 - R) / R;
      let y = -(py + 0.5 - R) / R;
      const r2raw = x * x + y * y;
      if (r2raw > 1) {
        const s = 1 / Math.sqrt(r2raw);
        x *= s * 0.9995;
        y *= s * 0.9995;
      }
      const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
      const n = [x, y, z];

      // Environment gradient: brighter overhead, cooler and darker below.
      const up = clamp01(n[1] * 0.5 + 0.5);
      const envR = mix(f.tintDown[0], f.tintUp[0], up);
      const envG = mix(f.tintDown[1], f.tintUp[1], up);
      const envB = mix(f.tintDown[2], f.tintUp[2], up);

      let diff = f.ambient
        + 0.62 * Math.max(0, dot(n, KEY))
        + 0.24 * Math.max(0, dot(n, FILL))
        + 0.16 * Math.max(0, dot(n, BOUNCE));

      // Anisotropy: squash the normal across the brush axis before the
      // specular test, which smears the highlight the way brushed metal does.
      const ns = nrm([n[0] * (1 - f.aniso * 0.92), n[1], n[2]]);
      let spec = 0;
      for (const [L, w] of [[KEY, 1], [FILL, 0.35]]) {
        const h = nrm([L[0], L[1], L[2] + 1]);
        spec += w * Math.pow(Math.max(0, dot(ns, h)), f.shine);
      }
      spec *= f.spec;

      if (f.brush > 0) {
        // Streaks run along the brush axis, so they vary across it.
        const t = fbm(n[0] * 34 + n[1] * 2.5) - 0.5;
        diff *= 1 + t * f.brush;
        spec *= 1 + t * f.brush * 1.6;
      }

      const fres = Math.pow(1 - clamp01(z), 4) * f.fresnel;

      const out = [
        clamp01(f.base[0] * diff * envR + spec + fres * envR),
        clamp01(f.base[1] * diff * envG + spec + fres * envG),
        clamp01(f.base[2] * diff * envB + spec + fres * envB),
      ];

      const i = (py * SIZE + px) * 4;
      // sRGB encode; three reads matcaps as sRGB.
      for (let c = 0; c < 3; c++) {
        const v = out[c] <= 0.0031308 ? out[c] * 12.92 : 1.055 * Math.pow(out[c], 1 / 2.4) - 0.055;
        data[i + c] = Math.round(clamp01(v) * 255);
      }
      data[i + 3] = 255;
    }
  }
  return data;
}

const WARM_UP = [1.02, 1.0, 0.96];
const COOL_DOWN = [0.72, 0.76, 0.86];

const FINISHES = {
  // ---- extrusion finishes ----
  'anodized-silver': {
    base: [0.74, 0.755, 0.78], spec: 0.30, shine: 26, aniso: 0.72, brush: 0.16,
    fresnel: 0.20, ambient: 0.30, tintUp: WARM_UP, tintDown: COOL_DOWN,
  },
  bronze: {
    base: [0.40, 0.285, 0.175], spec: 0.26, shine: 22, aniso: 0.68, brush: 0.15,
    fresnel: 0.16, ambient: 0.30, tintUp: [1.06, 0.98, 0.88], tintDown: [0.66, 0.62, 0.60],
  },
  'powder-black': {
    // Powder coat is a paint film: no brushing, tighter and weaker highlight.
    base: [0.085, 0.088, 0.095], spec: 0.20, shine: 44, aniso: 0, brush: 0,
    fresnel: 0.22, ambient: 0.34, tintUp: [1.0, 1.0, 1.02], tintDown: [0.8, 0.82, 0.9],
  },
  'powder-white': {
    base: [0.88, 0.885, 0.88], spec: 0.13, shine: 30, aniso: 0, brush: 0,
    fresnel: 0.10, ambient: 0.42, tintUp: WARM_UP, tintDown: [0.82, 0.85, 0.9],
  },

  // ---- injection-moulded endcaps ----
  // Diffuse-dominant with a soft, wide highlight and almost no edge sheen:
  // that read is what separates moulded plastic from anodised metal.
  'endcap-grey': {
    base: [0.40, 0.415, 0.435], spec: 0.11, shine: 12, aniso: 0, brush: 0,
    fresnel: 0.07, ambient: 0.40, tintUp: [1.0, 1.0, 1.0], tintDown: [0.84, 0.86, 0.9],
  },
  'endcap-black': {
    base: [0.065, 0.068, 0.075], spec: 0.11, shine: 14, aniso: 0, brush: 0,
    fresnel: 0.09, ambient: 0.42, tintUp: [1.0, 1.0, 1.02], tintDown: [0.82, 0.84, 0.92],
  },
  'endcap-white': {
    base: [0.775, 0.78, 0.775], spec: 0.10, shine: 12, aniso: 0, brush: 0,
    fresnel: 0.06, ambient: 0.46, tintUp: WARM_UP, tintDown: [0.84, 0.86, 0.9],
  },
  'endcap-bronze': {
    // Painted to match the extrusion, so warmer and flatter than the metal.
    base: [0.275, 0.20, 0.13], spec: 0.11, shine: 13, aniso: 0, brush: 0,
    fresnel: 0.08, ambient: 0.40, tintUp: [1.05, 0.99, 0.9], tintDown: [0.76, 0.72, 0.7],
  },
};

export function matcapNames() {
  return Object.keys(FINISHES);
}

/** Raw RGBA pixels for one finish. */
export function matcapPixels(name) {
  const f = FINISHES[name];
  if (!f) throw new Error(`unknown finish "${name}". Known: ${Object.keys(FINISHES).join(', ')}`);
  return renderMatcap(f);
}

export { FINISHES, renderMatcap };
