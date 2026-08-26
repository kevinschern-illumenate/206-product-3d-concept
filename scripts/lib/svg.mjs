// Flat 2D rendering of normalised profile data.
//
// The static thumbnail and the 3D view are built from the same point arrays,
// which is the only reliable way to make them register when one fades into
// the other.

import { bbox } from './geom.mjs';

const fmt = (n) => (Math.round(n * 1000) / 1000).toString();

export function loopToPath(loop) {
  if (!loop || loop.length < 3) return '';
  let d = `M${fmt(loop[0][0])} ${fmt(loop[0][1])}`;
  for (let i = 1; i < loop.length; i++) d += `L${fmt(loop[i][0])} ${fmt(loop[i][1])}`;
  return d + 'Z';
}

/** All loops of a profile, for bounds. Endcap is excluded by default. */
export function profileLoops(profile, { includeEndcap = false } = {}) {
  const loops = [];
  if (profile.body) loops.push(profile.body);
  for (const v of profile.voids || []) loops.push(v);
  if (profile.lens) loops.push(profile.lens);
  for (const s of profile.extraShells?.body || []) {
    loops.push(s.outline);
    for (const v of s.voids || []) loops.push(v);
  }
  for (const s of profile.extraShells?.lens || []) loops.push(s.outline);
  if (includeEndcap && profile.endcap) {
    loops.push(profile.endcap.outline);
    for (const v of profile.endcap.voids || []) loops.push(v);
  }
  return loops;
}

export const THEME = {
  body: '#c8ccd2',
  bodyStroke: '#7d848e',
  lens: '#f4f6f8',
  lensStroke: '#aab1ba',
  endcap: 'none',
  endcapStroke: '#d08a3c',
  bg: 'transparent',
};

/**
 * Render one profile's cross-section as an SVG.
 * `body` uses fill-rule evenodd so voids read as holes rather than solid fill.
 */
export function profileToSvg(profile, opts = {}) {
  const {
    size = 320,
    padding = 0.08,
    theme = THEME,
    includeEndcap = false,
    strokeWidth = null,
    background = null,
    title = null,
  } = opts;

  const loops = profileLoops(profile, { includeEndcap });
  const b = bbox(loops.flat());
  const span = Math.max(b.w, b.h) || 1;
  const pad = span * padding;
  const view = span + pad * 2;
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  const minX = cx - view / 2;
  const minY = cy - view / 2;
  const sw = strokeWidth ?? view / size * 1.4;

  // SVG y grows downward; flip so the profile is drawn the way it is modelled.
  const flip = `translate(0 ${fmt(minY * 2 + view)}) scale(1 -1)`;

  let bodyPath = loopToPath(profile.body);
  for (const v of profile.voids || []) bodyPath += loopToPath(v);
  for (const s of profile.extraShells?.body || []) {
    bodyPath += loopToPath(s.outline);
    for (const v of s.voids || []) bodyPath += loopToPath(v);
  }

  let lensPath = profile.lens ? loopToPath(profile.lens) : '';
  for (const s of profile.extraShells?.lens || []) lensPath += loopToPath(s.outline);

  const parts = [];
  if (background) parts.push(`<rect x="${fmt(minX)}" y="${fmt(minY)}" width="${fmt(view)}" height="${fmt(view)}" fill="${background}"/>`);
  parts.push(`<g transform="${flip}">`);
  if (bodyPath) {
    parts.push(`<path d="${bodyPath}" fill="${theme.body}" fill-rule="evenodd" stroke="${theme.bodyStroke}" stroke-width="${fmt(sw)}" stroke-linejoin="round"/>`);
  }
  if (lensPath) {
    parts.push(`<path d="${lensPath}" fill="${theme.lens}" fill-rule="evenodd" stroke="${theme.lensStroke}" stroke-width="${fmt(sw)}" stroke-linejoin="round"/>`);
  }
  if (includeEndcap && profile.endcap) {
    let ep = loopToPath(profile.endcap.outline);
    for (const v of profile.endcap.voids || []) ep += loopToPath(v);
    parts.push(`<path d="${ep}" fill="${theme.endcap}" fill-rule="evenodd" stroke="${theme.endcapStroke}" stroke-width="${fmt(sw * 0.8)}" stroke-dasharray="${fmt(sw * 3)} ${fmt(sw * 2)}"/>`);
  }
  parts.push('</g>');

  const titleTag = title ? `<title>${title.replace(/[<&]/g, '')}</title>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(minX)} ${fmt(minY)} ${fmt(view)} ${fmt(view)}" width="${size}" height="${size}" role="img">${titleTag}${parts.join('')}</svg>`;
}
