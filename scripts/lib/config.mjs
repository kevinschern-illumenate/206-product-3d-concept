// Pipeline configuration. Everything here is meant to be edited by whoever
// maintains the CAD, without touching pipeline code.

/**
 * Layer roles. Matching is case-insensitive and ignores spaces, underscores
 * and hyphens, so `ILM-BODY`, `ilm body` and `ilmbody` are all the same layer.
 *
 * ilLumenate's drawings use `profile` / `lens` / `ec`. The ILM-* names from the
 * original spec are kept as aliases so either convention imports cleanly.
 *
 * Note there is deliberately no required void layer: interior cutouts are
 * detected from loop nesting on the body layer, which is what the real
 * drawings actually contain. An explicit void layer is honoured if present.
 */
export const LAYER_ROLES = {
  body: ['profile', 'ilmbody', 'body', 'extrusion', 'alu', 'aluminium', 'aluminum'],
  lens: ['lens', 'ilmlens', 'diffuser', 'lense'],
  void: ['ilmvoid', 'void', 'voids', 'cutout', 'cutouts'],
  endcap: ['ec', 'ilmendcap', 'endcap', 'cap'],
  endcapVoid: ['ilmendcapvoid', 'ecvoid', 'endcapvoid'],
};

export const TUNING = {
  /** Vertices closer than this are welded together. Millimetres. */
  weldEpsilon: 0.01,
  /** Max chord deviation when tessellating arcs, circles, splines. Millimetres. */
  arcTolerance: 0.02,
  /** Starting RDP tolerance. Millimetres. */
  simplifyTolerance: 0.02,
  /** Hard cap on points per loop; the tolerance is tightened until it fits. */
  maxPointsPerLoop: 150,
  /** Loops smaller than this are construction noise, not geometry. mm^2. */
  minLoopArea: 0.02,
  /**
   * A profile is rotated to lens-up only when its lens already points within
   * this many degrees of an axis. Beyond that it is left as drawn, which is
   * what keeps 45-degree corner profiles from being snapped flat.
   */
  orientSnapDegrees: 30,
  /** Coordinate precision written to profiles.json. 3 = micron. */
  precision: 3,
};

/**
 * Extrusion depths, in millimetres. Re-exported from src/extrusion.js so the
 * pipeline, the QA renderer and the browser cannot disagree about them.
 */
export { DEFAULT_EXTRUSION as EXTRUSION } from '../../src/extrusion.js';

/** DXF $INSUNITS -> millimetres. */
export const UNIT_SCALE = {
  0: 1,          // unitless; assume the drawing is already in mm
  1: 25.4,       // inches
  2: 304.8,      // feet
  4: 1,          // millimetres
  5: 10,         // centimetres
  6: 1000,       // metres
  8: 0.0254,     // microinches
  9: 0.0254,     // mils
  10: 914.4,     // yards
  11: 1e-7,      // angstroms
  12: 1e-6,      // nanometres
  13: 0.001,     // microns
  14: 100,       // decimetres
  15: 10000,     // decametres
  16: 100000,    // hectometres
  17: 1e9,       // gigametres
};

export const UNIT_NAMES = {
  0: 'unitless', 1: 'inches', 2: 'feet', 4: 'mm', 5: 'cm', 6: 'm', 13: 'microns',
};

/** Normalise a layer name for matching. */
export function normaliseLayerName(name) {
  return String(name || '').toLowerCase().replace(/[\s_\-.]/g, '');
}

/** Resolve a raw DXF layer name to a role, or null when it is not ours. */
export function layerRole(name) {
  const n = normaliseLayerName(name);
  for (const [role, aliases] of Object.entries(LAYER_ROLES)) {
    if (aliases.includes(n)) return role;
  }
  return null;
}
