// Extrusion parameters, in millimetres.
//
// Deliberately dependency-free so both sides can share it: the offline
// pipeline and QA renderer import it through scripts/lib/config.mjs, and the
// browser imports it through geometry.js. One number, one place — otherwise
// the contact sheet and the live viewer can silently drift apart.

export const DEFAULT_EXTRUSION = {
  /**
   * Every profile extrudes to the same length regardless of the SKU's real
   * run length, so a 2ft channel and a 16ft channel render as visually
   * consistent cards.
   */
  bodyDepth: 150,
  lensDepth: 150,
  endcapDepth: 2,
  /**
   * The endcap's back face sits a hair behind z=0 rather than exactly on it.
   * The body's front cap face is at z=0 facing -Z and the endcap's back face
   * would be at z=0 facing +Z: coincident and back-to-back, which flickers on
   * most GPUs. Nudging the endcap back separates them.
   *
   * The alternative — dropping the body's front cap — breaks every profile
   * that has no endcap.
   */
  endcapZOffset: -0.01,
};

/** Total depth of the assembled profile, for camera framing. */
export function totalDepth(extrusion = DEFAULT_EXTRUSION) {
  return extrusion.bodyDepth + extrusion.endcapDepth - extrusion.endcapZOffset;
}
