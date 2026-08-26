// Finish presets and the three material slots every profile uses.
//
// Two shading paths, switchable at runtime:
//
//   matcap   (default) MeshMatcapMaterial. No lights, no environment, one
//            texture fetch. The right call at thumbnail size.
//   physical MeshPhysicalMaterial + a procedural environment. Kept behind a
//            flag so marketing can A/B it for a hero placement.
//
// Known limitation of the matcap path: an extrusion is almost entirely flat
// faces, and every point on a flat face shares one view-space normal, so it
// samples a single texel. Matcaps therefore give plausible per-face metal
// tones but cannot show brush texture across a face. Anything that needs
// visible brushing needs the physical path with a real anisotropic map.

import {
  MeshMatcapMaterial, MeshPhysicalMaterial, TextureLoader, SRGBColorSpace, Color,
} from 'three';

/**
 * Endcaps are injection-moulded plastic, not anodised metal, and are paired
 * to the extrusion finish rather than chosen independently.
 */
export const FINISHES = {
  'anodized-silver': {
    label: 'Anodized silver',
    matcap: 'anodized-silver',
    endcapMatcap: 'endcap-grey',
    endcapLabel: 'Grey plastic',
    physical: { color: 0xc9ccd1, metalness: 1.0, roughness: 0.34 },
    endcapPhysical: { color: 0x74787e, metalness: 0.0, roughness: 0.52, clearcoat: 0.25 },
  },
  bronze: {
    label: 'Bronze',
    matcap: 'bronze',
    endcapMatcap: 'endcap-bronze',
    endcapLabel: 'Bronze painted',
    physical: { color: 0x8a6742, metalness: 1.0, roughness: 0.38 },
    endcapPhysical: { color: 0x5d452c, metalness: 0.0, roughness: 0.5, clearcoat: 0.3 },
  },
  'powder-black': {
    label: 'Black powder coat',
    matcap: 'powder-black',
    endcapMatcap: 'endcap-black',
    endcapLabel: 'Black plastic',
    physical: { color: 0x1b1d21, metalness: 0.0, roughness: 0.46, clearcoat: 0.35 },
    endcapPhysical: { color: 0x141619, metalness: 0.0, roughness: 0.56, clearcoat: 0.2 },
  },
  'powder-white': {
    label: 'White powder coat',
    matcap: 'powder-white',
    endcapMatcap: 'endcap-white',
    endcapLabel: 'White plastic',
    physical: { color: 0xe8e9e7, metalness: 0.0, roughness: 0.44, clearcoat: 0.3 },
    endcapPhysical: { color: 0xd2d3d0, metalness: 0.0, roughness: 0.55, clearcoat: 0.15 },
  },
};

export const DEFAULT_FINISH = 'anodized-silver';

/**
 * White opal diffuser. It has to read as a diffusing lens — not white plastic,
 * not clear glass. These numbers are a starting point and a review item, not
 * a settled answer.
 */
export const LENS_PRESETS = {
  'opal-white': {
    label: 'White opal',
    color: 0xf1f3f5,
    roughness: 0.86,
    transmission: 0.42,
    thickness: 1.6,
    ior: 1.46,
  },
};

export const DEFAULT_LENS = 'opal-white';

export class MaterialLibrary {
  /**
   * @param {string} assetBase URL that public/matcaps/ sits under
   */
  constructor(assetBase) {
    this.assetBase = assetBase.replace(/\/+$/, '');
    this.loader = new TextureLoader();
    this.textures = new Map();
    this.cache = new Map();
    this.environment = null;
    this.lensParams = {};
  }

  /** Matcap textures load on demand; a finish nobody selects is never fetched. */
  matcapTexture(name) {
    if (this.textures.has(name)) return this.textures.get(name);
    const tex = this.loader.load(`${this.assetBase}/matcaps/${name}.png`);
    tex.colorSpace = SRGBColorSpace;
    this.textures.set(name, tex);
    return tex;
  }

  /**
   * Live-tune the lens without rebuilding materials. The opal values are a
   * starting point and an explicit review item, so they need to be adjustable
   * without a code round-trip.
   */
  setLensParams(params) {
    this.lensParams = { ...this.lensParams, ...params };
    for (const set of this.cache.values()) {
      if (!set.lens) continue;
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && k in set.lens) set.lens[k] = v;
      }
      set.lens.needsUpdate = true;
    }
  }

  setEnvironment(envTexture) {
    this.environment = envTexture;
    for (const set of this.cache.values()) {
      for (const key of ['body', 'endcap', 'lens']) {
        const m = set[key];
        if (m && 'envMap' in m) { m.envMap = envTexture; m.needsUpdate = true; }
      }
    }
  }

  /**
   * @param {{finish:string, lens:string, shading:'matcap'|'physical'}} opts
   * @returns {{body:object, lens:object, endcap:object}}
   */
  get(opts) {
    const finishKey = FINISHES[opts.finish] ? opts.finish : DEFAULT_FINISH;
    const lensKey = LENS_PRESETS[opts.lens] ? opts.lens : DEFAULT_LENS;
    const shading = opts.shading === 'physical' ? 'physical' : 'matcap';
    const key = `${finishKey}|${lensKey}|${shading}`;
    if (this.cache.has(key)) return this.cache.get(key);

    const finish = FINISHES[finishKey];
    const lensPreset = LENS_PRESETS[lensKey];
    let body;
    let endcap;

    if (shading === 'matcap') {
      body = new MeshMatcapMaterial({ matcap: this.matcapTexture(finish.matcap) });
      endcap = new MeshMatcapMaterial({ matcap: this.matcapTexture(finish.endcapMatcap) });
    } else {
      body = new MeshPhysicalMaterial({ ...finish.physical, envMapIntensity: 1.0 });
      endcap = new MeshPhysicalMaterial({ ...finish.endcapPhysical, envMapIntensity: 0.7 });
      if (this.environment) {
        body.envMap = this.environment;
        endcap.envMap = this.environment;
      }
    }
    body.name = `body:${finishKey}`;
    endcap.name = `endcap:${finishKey}`;

    const lens = new MeshPhysicalMaterial({
      color: new Color(lensPreset.color),
      roughness: lensPreset.roughness,
      metalness: 0,
      transmission: lensPreset.transmission,
      thickness: lensPreset.thickness,
      ior: lensPreset.ior,
      envMapIntensity: 0.55,
    });
    lens.name = `lens:${lensKey}`;
    if (this.environment) lens.envMap = this.environment;
    // Carry over any live tuning already applied.
    for (const [k, v] of Object.entries(this.lensParams || {})) {
      if (v !== undefined && k in lens) lens[k] = v;
    }

    const set = { body, lens, endcap };
    this.cache.set(key, set);
    return set;
  }

  dispose() {
    for (const set of this.cache.values()) {
      for (const m of Object.values(set)) m.dispose();
    }
    for (const t of this.textures.values()) t.dispose();
    this.cache.clear();
    this.textures.clear();
  }
}
