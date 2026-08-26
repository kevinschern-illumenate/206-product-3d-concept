// A tiny procedural environment, used only by the physical-material A/B path.
//
// Metals render black without something to reflect, so the alternative to a
// matcap needs an environment map. Rather than shipping an HDRI, this builds a
// 64x32 equirectangular gradient — sky, horizon band, floor — and lets
// PMREMGenerator turn it into a prefiltered cube. It is a few hundred bytes of
// code instead of a few hundred kilobytes of texture.

import { DataTexture, RGBAFormat, HalfFloatType, EquirectangularReflectionMapping, PMREMGenerator } from 'three';

const W = 64;
const H = 32;

// Float16 packing, because HalfFloatType data textures want Uint16 storage.
function toHalf(val) {
  const f = new Float32Array(1);
  const i = new Int32Array(f.buffer);
  f[0] = val;
  const x = i[0];
  let bits = (x >> 16) & 0x8000;
  let m = (x >> 12) & 0x07ff;
  const e = (x >> 23) & 0xff;
  if (e < 103) return bits;
  if (e > 142) return bits | 0x7c00;
  if (e < 113) {
    m |= 0x0800;
    bits |= (m >> (114 - e)) + ((m >> (113 - e)) & 1);
    return bits;
  }
  bits |= ((e - 112) << 10) | (m >> 1);
  bits += m & 1;
  return bits;
}

function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

const SKY = [0.62, 0.68, 0.78];
const HORIZON = [1.35, 1.34, 1.30];
const FLOOR = [0.20, 0.20, 0.22];

export function createStudioEnvironment(renderer) {
  const data = new Uint16Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const v = y / (H - 1);           // 0 = top of the sphere
    let c;
    if (v < 0.44) c = mix(SKY, HORIZON, Math.pow(v / 0.44, 1.6));
    else if (v < 0.54) c = HORIZON;  // a bright band gives extrusions their edge highlight
    else c = mix(HORIZON, FLOOR, Math.pow((v - 0.54) / 0.46, 0.7));

    for (let x = 0; x < W; x++) {
      // A soft key on one side, so rotation produces moving highlights.
      const u = x / W;
      const key = 1 + 0.55 * Math.pow(Math.max(0, Math.cos((u - 0.28) * Math.PI * 2)), 6);
      const i = (y * W + x) * 4;
      data[i] = toHalf(c[0] * key);
      data[i + 1] = toHalf(c[1] * key);
      data[i + 2] = toHalf(c[2] * key);
      data[i + 3] = toHalf(1);
    }
  }

  const tex = new DataTexture(data, W, H, RGBAFormat, HalfFloatType);
  tex.mapping = EquirectangularReflectionMapping;
  tex.needsUpdate = true;

  const pmrem = new PMREMGenerator(renderer);
  const target = pmrem.fromEquirectangular(tex);
  pmrem.dispose();
  tex.dispose();
  return target.texture;
}
