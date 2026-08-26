// Heavy chunk: three.js plus the viewer. Loaded on demand by the tiny loader
// in index.js, never on page load, so a landing page's first paint is
// completely unaffected by this feature existing.

import { ProfileViewer, isWebGLAvailable, GRID_SPACING_MM } from './viewer.js';
import { FINISHES, LENS_PRESETS, DEFAULT_FINISH, DEFAULT_LENS } from './materials.js';
import { DEFAULT_EXTRUSION } from './geometry.js';

const core = {
  ProfileViewer,
  isWebGLAvailable,
  FINISHES,
  LENS_PRESETS,
  DEFAULT_FINISH,
  DEFAULT_LENS,
  DEFAULT_EXTRUSION,
  GRID_SPACING_MM,
};

window.__ILM_VIEWER_CORE__ = core;
if (typeof window.__ILM_VIEWER_CORE_READY__ === 'function') {
  window.__ILM_VIEWER_CORE_READY__(core);
}

export default core;
