// One WebGL canvas for the whole page.
//
// Browsers cap concurrent WebGL contexts (commonly 8-16 before the oldest are
// dropped), so a grid of 40 cards each with its own canvas fails visibly. This
// keeps a single fixed, pointer-transparent canvas parked off-screen, moves and
// resizes it to the hovered card, swaps in that profile's geometry, and fades
// it up over the static CAD drawing.

import {
  Scene, OrthographicCamera, WebGLRenderer, HemisphereLight, DirectionalLight,
  GridHelper, Vector3, Box3, NoToneMapping, ACESFilmicToneMapping,
} from 'three';

import { buildProfileGroup, DEFAULT_EXTRUSION } from './geometry.js';
import { MaterialLibrary, DEFAULT_FINISH, DEFAULT_LENS } from './materials.js';

const DEG = Math.PI / 180;

// Matches the angle the offline QA contact sheet renders, so what marketing
// signs off on in the contact sheet is what the browser draws.
const ISO_YAW = 145 * DEG;
const ISO_PITCH = 26 * DEG;

// The camera auto-fits to each profile individually, so two profiles of very
// different real-world size can end up rendered at the same apparent size on
// screen. A ground grid fixed in real-world millimetres — unlike the profile,
// it is never included in the auto-fit bounds — reads as fewer/bigger squares
// next to a small profile and more/smaller squares next to a big one, giving
// a true sense of scale without touching the framing math.
export const GRID_SPACING_MM = 10;
const GRID_EXTENT_MM = 1000;

const DEFAULTS = {
  finish: DEFAULT_FINISH,
  lens: DEFAULT_LENS,
  shading: 'matcap',
  /** Radians per second at full speed. */
  rotationSpeed: 0,
  /**
   * Degrees of travel. 0 means continuous rotation, which forces the framing
   * to allow for every angle and therefore renders the profile smaller.
   */
  sweepDegrees: 0,
  /** Seconds to ease from rest up to full speed. */
  spinUp: 0.7,
  fadeMs: 150,
  padding: 0.05,
  maxPixelRatio: 2,
  cacheSize: 32,
  showGrid: true,
};

function cameraDirection() {
  // Derived from the same Rx(pitch) * Ry(yaw) the QA renderer uses.
  const cx = Math.cos(ISO_PITCH), sx = Math.sin(ISO_PITCH);
  const cy = Math.cos(ISO_YAW), sy = Math.sin(ISO_YAW);
  return new Vector3(-cx * sy, sx, cx * cy);
}

export function isWebGLAvailable() {
  try {
    const canvas = document.createElement('canvas');
    return !!(window.WebGLRenderingContext
      && (canvas.getContext('webgl2') || canvas.getContext('webgl')));
  } catch {
    return false;
  }
}

export class ProfileViewer {
  constructor(config = {}) {
    this.options = { ...DEFAULTS, ...config.options };
    this.extrusion = config.extrusion || DEFAULT_EXTRUSION;
    this.assetBase = config.assetBase || '.';

    this.reducedMotion = window.matchMedia
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      pointerEvents: 'none',   // never swallow events Webflow's IX2 needs
      opacity: '0',
      zIndex: String(config.zIndex ?? 2147482000),
      transition: `opacity ${this.options.fadeMs}ms ease-out`,
      willChange: 'transform, opacity',
      contain: 'strict',
    });
    this.canvas.setAttribute('aria-hidden', 'true');
    document.body.appendChild(this.canvas);

    this.renderer = new WebGLRenderer({
      canvas: this.canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'low-power',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.options.maxPixelRatio));
    this.renderer.setClearAlpha(0);

    this.scene = new Scene();
    this.camera = new OrthographicCamera(-1, 1, 1, -1, -1000, 1000);
    this.camera.up.set(0, 1, 0);
    this.direction = cameraDirection();

    // Lights exist for the lens and the physical A/B path; matcap ignores them.
    const hemi = new HemisphereLight(0xffffff, 0x8b9099, 2.0);
    const key = new DirectionalLight(0xffffff, 1.8);
    key.position.set(-2, 3, 2);
    this.scene.add(hemi, key);

    // Scale reference. Lives directly in the scene, never in the profile's
    // group, so it sits still while the profile spins and is never counted
    // toward the auto-fit bounds in _frame(). Low, uniform-tone opacity keeps
    // it a quiet ruler rather than something competing with the finish for
    // attention against either a light or a dark card background.
    const divisions = Math.round(GRID_EXTENT_MM / GRID_SPACING_MM);
    this.grid = new GridHelper(GRID_EXTENT_MM, divisions, 0x8f97a1, 0x8f97a1);
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.35;
    this.grid.material.depthWrite = false;
    this.grid.visible = this.options.showGrid;
    this.scene.add(this.grid);

    this.materials = new MaterialLibrary(this.assetBase);
    this.cache = new Map();

    this.active = null;          // { element, id, entry }
    this.targetOpacity = 0;
    this.currentOpacity = 0;
    this.spin = 0;
    this.spinVelocity = 0;
    this.rafId = null;
    this.lastTime = 0;
    this.needsPlacement = false;

    this.stats = {
      /** Milliseconds from the first show() request to the first drawn frame. */
      firstFrameMs: null,
      fps: 0,
      profilesBuilt: 0,
      triangles: 0,
      drawCalls: 0,
    };
    this._fpsFrames = 0;
    this._fpsSince = 0;
    this._firstRequestAt = null;

    this._onScroll = () => { this.needsPlacement = true; this._wake(); };
    this._onResize = () => {
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.options.maxPixelRatio));
      this.needsPlacement = true;
      this._wake();
    };
    this._onVisibility = () => {
      if (document.hidden) this._sleep();
      else if (this.active || this.currentOpacity > 0) this._wake();
    };

    addEventListener('scroll', this._onScroll, { passive: true, capture: true });
    addEventListener('resize', this._onResize, { passive: true });
    document.addEventListener('visibilitychange', this._onVisibility);
  }

  setOptions(patch) {
    const previous = { ...this.options };
    Object.assign(this.options, patch);
    if (patch.shading && patch.shading !== previous.shading) {
      this.renderer.toneMapping = patch.shading === 'physical' ? ACESFilmicToneMapping : NoToneMapping;
      if (patch.shading === 'physical' && !this.materials.environment) this._ensureEnvironment();
    }
    if (patch.finish !== undefined || patch.lens !== undefined || patch.shading !== undefined) {
      this._applyMaterials();
      // Framing depends on the sweep, not the finish, but reapply anyway in
      // case the sweep changed in the same patch.
    }
    if (patch.lensParams) this.materials.setLensParams(patch.lensParams);
    if (patch.sweepDegrees !== undefined) this.needsPlacement = true;
    if (patch.showGrid !== undefined) this.grid.visible = patch.showGrid;
    this._wake();
  }

  async _ensureEnvironment() {
    if (this.materials.environment || this._envPending) return;
    this._envPending = true;
    const { createStudioEnvironment } = await import('./env.js');
    this.materials.setEnvironment(createStudioEnvironment(this.renderer));
    this._envPending = false;
    this._wake();
  }

  _materialSet() {
    return this.materials.get({
      finish: this.options.finish,
      lens: this.options.lens,
      shading: this.options.shading,
    });
  }

  _applyMaterials() {
    const set = this._materialSet();
    for (const entry of this.cache.values()) {
      for (const [name, mesh] of Object.entries(entry.parts)) {
        if (set[name]) mesh.material = set[name];
      }
    }
  }

  /** Geometry is cached per profile; materials are swapped, never rebuilt. */
  _entryFor(id, profile) {
    if (this.cache.has(id)) {
      const entry = this.cache.get(id);
      this.cache.delete(id);
      this.cache.set(id, entry);      // refresh LRU position
      return entry;
    }
    const built = buildProfileGroup(profile, this._materialSet(), this.extrusion);
    let triangles = 0;
    for (const g of Object.values(built.geometries)) {
      if (g) triangles += g.getAttribute('position').count / 3;
    }
    const entry = { ...built, triangles, frames: null };
    this.cache.set(id, entry);
    this.stats.profilesBuilt++;

    while (this.cache.size > this.options.cacheSize) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === id) break;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (this.active?.id !== oldestKey) oldest.dispose();
    }
    return entry;
  }

  /**
   * Fit the orthographic frustum to the profile.
   *
   * The bounds are taken across every rotation the profile will actually pass
   * through, so a continuous spin never clips and never pumps the zoom.
   */
  _frame(entry, width, height) {
    const aspect = width / Math.max(1, height);
    const box = new Box3().setFromObject(entry.group);
    // Rest the grid at the profile's true bottom, in the same millimetres the
    // profile is modelled in, so square size stays an honest scale reference.
    this.grid.position.set(0, box.min.y, 0);
    const corners = [];
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) corners.push(new Vector3(x, y, z));
      }
    }

    const sweep = this.reducedMotion ? 0 : this.options.sweepDegrees;
    let angles;
    if (this.reducedMotion || this.options.rotationSpeed === 0) angles = [0];
    else if (sweep > 0) {
      angles = [];
      const steps = 8;
      for (let i = 0; i <= steps; i++) angles.push((-sweep / 2 + (sweep * i) / steps) * DEG);
    } else {
      angles = [];
      for (let i = 0; i < 24; i++) angles.push((i / 24) * Math.PI * 2);
    }

    this.camera.position.copy(this.direction).multiplyScalar(1000);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateMatrixWorld();
    const toCam = this.camera.matrixWorldInverse;

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const v = new Vector3();
    for (const a of angles) {
      const cos = Math.cos(a), sin = Math.sin(a);
      for (const c of corners) {
        v.set(c.x * cos + c.z * sin, c.y, -c.x * sin + c.z * cos);
        v.applyMatrix4(toCam);
        if (v.x < minX) minX = v.x;
        if (v.x > maxX) maxX = v.x;
        if (v.y < minY) minY = v.y;
        if (v.y > maxY) maxY = v.y;
      }
    }

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const pad = 1 + this.options.padding;
    let halfH = ((maxY - minY) / 2) * pad;
    let halfW = ((maxX - minX) / 2) * pad;
    // Preserve aspect: grow whichever axis is short.
    if (halfW / halfH > aspect) halfH = halfW / aspect;
    else halfW = halfH * aspect;

    this.camera.left = cx - halfW;
    this.camera.right = cx + halfW;
    this.camera.top = cy + halfH;
    this.camera.bottom = cy - halfH;
    this.camera.near = -2000;
    this.camera.far = 2000;
    this.camera.updateProjectionMatrix();
  }

  _place() {
    if (!this.active) return;
    const rect = this.active.element.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (w !== this._w || h !== this._h) {
      this.renderer.setSize(w, h, true);
      this.canvas.style.position = 'fixed';
      this._w = w;
      this._h = h;
    }
    this.canvas.style.transform = `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top)}px, 0)`;
    this._frame(this.active.entry, w, h);
    this.needsPlacement = false;
  }

  /** @param {HTMLElement} element @param {string} id @param {object} profile */
  show(element, id, profile) {
    if (!profile) return;
    // Timed from the request, not from construction: the viewer may have been
    // built minutes earlier when the grid first scrolled into view.
    if (this._firstRequestAt === null) this._firstRequestAt = performance.now();
    if (this.active && this.active.id === id && this.active.element === element) {
      this.targetOpacity = 1;
      this._wake();
      return;
    }
    const entry = this._entryFor(id, profile);
    if (this.active) this.scene.remove(this.active.entry.group);
    entry.group.rotation.y = 0;
    this.spin = 0;
    this.spinVelocity = 0;
    this.scene.add(entry.group);
    this.active = { element, id, entry };
    this.stats.triangles = entry.triangles;
    this.needsPlacement = true;
    this.targetOpacity = 1;
    this._wake();
  }

  hide() {
    this.targetOpacity = 0;
    this._wake();
  }

  isShowing(element) {
    return !!this.active && this.active.element === element && this.targetOpacity === 1;
  }

  _wake() {
    if (this.rafId !== null || document.hidden) return;
    this.lastTime = performance.now();
    this._fpsSince = this.lastTime;
    this._fpsFrames = 0;
    this.rafId = requestAnimationFrame(this._tick);
  }

  _sleep() {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.stats.fps = 0;
  }

  _tick = (now) => {
    this.rafId = null;
    const dt = Math.min(0.05, (now - this.lastTime) / 1000);
    this.lastTime = now;

    // Fade toward the target rather than snapping, so hover-out parks cleanly.
    const step = dt * (1000 / this.options.fadeMs);
    if (this.currentOpacity < this.targetOpacity) {
      this.currentOpacity = Math.min(this.targetOpacity, this.currentOpacity + step);
    } else if (this.currentOpacity > this.targetOpacity) {
      this.currentOpacity = Math.max(this.targetOpacity, this.currentOpacity - step);
    }
    this.canvas.style.opacity = String(this.currentOpacity);

    if (this.active) {
      if (this.needsPlacement) this._place();

      if (!this.reducedMotion && this.targetOpacity > 0) {
        // Ease in from rest instead of snapping to full speed.
        const target = this.options.rotationSpeed;
        const rate = target / Math.max(0.01, this.options.spinUp);
        this.spinVelocity = Math.min(target, this.spinVelocity + rate * dt);
      } else {
        this.spinVelocity = Math.max(0, this.spinVelocity - dt * 2);
      }

      if (this.spinVelocity > 0) {
        this.spin += this.spinVelocity * dt;
        const sweep = this.options.sweepDegrees;
        this.active.entry.group.rotation.y = sweep > 0
          ? Math.sin(this.spin) * (sweep / 2) * DEG
          : this.spin;
      }

      this.renderer.render(this.scene, this.camera);
      if (this.stats.firstFrameMs === null && this._firstRequestAt !== null) {
        this.stats.firstFrameMs = Math.round(performance.now() - this._firstRequestAt);
      }
      this.stats.drawCalls = this.renderer.info.render.calls;
    }

    this._fpsFrames++;
    if (now - this._fpsSince >= 500) {
      this.stats.fps = Math.round((this._fpsFrames * 1000) / (now - this._fpsSince));
      this._fpsFrames = 0;
      this._fpsSince = now;
    }

    const stillFading = this.currentOpacity !== this.targetOpacity;
    const stillSpinning = this.spinVelocity > 0 && this.targetOpacity > 0;
    if (stillFading || stillSpinning) {
      this.rafId = requestAnimationFrame(this._tick);
      return;
    }

    // Fully faded out: park the canvas and stop the loop entirely.
    if (this.targetOpacity === 0 && this.currentOpacity === 0) {
      if (this.active) {
        this.scene.remove(this.active.entry.group);
        this.active = null;
      }
      this.renderer.clear();
      this.stats.fps = 0;
      return;
    }
    this.rafId = requestAnimationFrame(this._tick);
  };

  destroy() {
    this._sleep();
    removeEventListener('scroll', this._onScroll, { capture: true });
    removeEventListener('resize', this._onResize);
    document.removeEventListener('visibilitychange', this._onVisibility);
    for (const entry of this.cache.values()) entry.dispose();
    this.cache.clear();
    this.grid.geometry.dispose();
    this.grid.material.dispose();
    this.materials.dispose();
    this.renderer.dispose();
    this.canvas.remove();
  }
}
