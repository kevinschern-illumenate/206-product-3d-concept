// The loader. This is the file Webflow gets as a single <script> tag.
//
// It contains no three.js. It scans for cards, wires hover and tap, and only
// when someone actually shows intent does it fetch the core chunk and
// profiles.json. If WebGL is missing, the fetch fails, or anything at all
// throws, the static CAD thumbnail is simply left alone — the 3D layer is
// strictly additive and must never be able to break the page.

const ATTR = 'data-ilm-profile';
const CLASS = 'ilm-3d';
const BADGE_CLASS = 'ilm-3d__badge';
const SCALE_CLASS = 'ilm-3d__scale';

const STYLE = `
.${CLASS}--host{position:relative}
/* The flat drawing gives way as the 3D fades up, so the two are never both
   visible at once. Cross-fading over the same duration reads as the drawing
   lifting into 3D rather than as something being drawn on top of it. */
.${CLASS}--host img,.${CLASS}--host [data-ilm-thumb]{transition:opacity .15s ease-out}
.${CLASS}--host.${CLASS}--active img,.${CLASS}--host.${CLASS}--active [data-ilm-thumb]{opacity:0}
@media (prefers-reduced-motion:reduce){
 .${CLASS}--host img,.${CLASS}--host [data-ilm-thumb]{transition:none}
}
.${BADGE_CLASS}{position:absolute;right:8px;bottom:8px;z-index:2;display:inline-flex;
 align-items:center;gap:4px;margin:0;padding:3px 7px;border:1px solid rgba(17,19,23,.16);
 border-radius:4px;background:rgba(255,255,255,.92);color:#3a4048;
 font:600 10px/1.35 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
 letter-spacing:.06em;cursor:pointer;opacity:0;transition:opacity .14s ease-out;
 -webkit-appearance:none;appearance:none}
.${BADGE_CLASS}:focus-visible{opacity:1;outline:2px solid #2f6fd0;outline-offset:2px}
.${BADGE_CLASS}[aria-pressed="true"]{background:#2f6fd0;border-color:#2f6fd0;color:#fff}
@media (hover:hover){
 /* Hover drives the 3D view here, so the badge must never be able to
    intercept a click meant for the card. It stays keyboard reachable. */
 .${BADGE_CLASS}{pointer-events:none}
 .${CLASS}--host:hover .${BADGE_CLASS}{opacity:.85}
}
@media (hover:none){
 .${BADGE_CLASS}{opacity:.9;pointer-events:auto}
}
@media (prefers-reduced-motion:reduce){
 .${BADGE_CLASS}{transition:none}
}
/* Tells the viewer what one square of the scale grid in the 3D view is worth.
   Only meaningful once the 3D view is actually showing, so it fades with it
   rather than sitting on the flat CAD drawing. */
.${SCALE_CLASS}{position:absolute;left:8px;bottom:8px;z-index:2;margin:0;
 padding:3px 7px;border-radius:4px;background:rgba(255,255,255,.92);color:#3a4048;
 font:600 10px/1.35 ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
 letter-spacing:.02em;pointer-events:none;opacity:0;transition:opacity .14s ease-out}
.${CLASS}--host.${CLASS}--active .${SCALE_CLASS}{opacity:.85}
@media (prefers-reduced-motion:reduce){
 .${SCALE_CLASS}{transition:none}
}
`;

function readConfig() {
  const script = document.currentScript;
  const data = script ? script.dataset : {};
  let base = '.';
  if (script && script.src) {
    base = script.src.replace(/\/[^/]*$/, '');
  }
  const user = window.ILM_VIEWER_CONFIG || {};
  return {
    base,
    coreUrl: user.coreUrl || data.ilmCore || `${base}/illumenate-viewer.core.min.js`,
    profilesUrl: user.profilesUrl || data.ilmProfiles || `${base}/profiles.json`,
    assetBase: user.assetBase || data.ilmAssets || base,
    selector: user.selector || data.ilmSelector || `[${ATTR}]`,
    options: {
      finish: user.finish || data.ilmFinish,
      lens: user.lens || data.ilmLens,
      shading: user.shading || data.ilmShading,
      rotationSpeed: num(user.rotationSpeed ?? data.ilmRotationSpeed),
      sweepDegrees: num(user.sweepDegrees ?? data.ilmSweep),
    },
    debug: !!(user.debug || data.ilmDebug),
  };
}

function num(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function clean(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

const config = readConfig();

const state = {
  cards: new Map(),          // element -> { id, badge }
  profiles: null,
  core: null,
  viewer: null,
  loading: null,
  failed: false,
  hovered: null,
  pinned: null,              // touch: the card toggled on
  listeners: [],
};

const hoverCapable = !window.matchMedia || window.matchMedia('(hover:hover)').matches;

function log(...args) {
  if (config.debug) console.log('[ilm-viewer]', ...args);
}

function emit(name, detail) {
  for (const fn of state.listeners) {
    try { fn(name, detail); } catch { /* a listener must not break the viewer */ }
  }
}

// ------------------------------------------------------------ lazy loading --

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = url;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(`could not load ${url}`));
    document.head.appendChild(el);
  });
}

async function ensureLoaded() {
  if (state.viewer) return state.viewer;
  if (state.failed) return null;
  if (state.loading) return state.loading;

  state.loading = (async () => {
    const started = performance.now();
    const [, profilesResponse] = await Promise.all([
      window.__ILM_VIEWER_CORE__ ? Promise.resolve() : loadScript(config.coreUrl),
      fetch(config.profilesUrl, { credentials: 'omit' }),
    ]);
    if (!profilesResponse.ok) {
      throw new Error(`profiles.json responded ${profilesResponse.status}`);
    }
    const core = window.__ILM_VIEWER_CORE__;
    if (!core) throw new Error('core bundle loaded but did not register');
    if (!core.isWebGLAvailable()) throw new Error('WebGL unavailable');

    state.profiles = await profilesResponse.json();
    state.core = core;
    for (const { scale } of state.cards.values()) {
      if (scale) scale.textContent = `grid ${core.GRID_SPACING_MM} mm`;
    }
    state.viewer = new core.ProfileViewer({
      assetBase: config.assetBase,
      options: clean(config.options),
    });
    log(`loaded in ${Math.round(performance.now() - started)}ms`,
      Object.keys(state.profiles).length, 'profiles');
    emit('ready', { viewer: state.viewer, profiles: state.profiles, ms: Math.round(performance.now() - started) });
    return state.viewer;
  })().catch((err) => {
    // Never let this break the page. The CAD thumbnail is still there.
    state.failed = true;
    console.warn('[ilm-viewer] disabled:', err.message);
    for (const [element, { badge, scale }] of state.cards.entries()) {
      badge?.remove();
      scale?.remove();
      element.classList.remove(`${CLASS}--active`);
    }
    emit('failed', { error: err });
    return null;
  });

  return state.loading;
}

let prefetchQueued = false;
function prefetch() {
  if (prefetchQueued || state.viewer || state.failed) return;
  prefetchQueued = true;
  const go = () => ensureLoaded();
  if (window.requestIdleCallback) requestIdleCallback(go, { timeout: 2500 });
  else setTimeout(go, 400);
}

// ------------------------------------------------------------- interaction --

async function activate(element) {
  const card = state.cards.get(element);
  if (!card) return;
  const viewer = await ensureLoaded();
  if (!viewer) return;
  const profile = state.profiles[card.id];
  if (!profile) {
    log(`no profile "${card.id}" in profiles.json`);
    return;
  }
  // The pointer may have moved on while the bundle was in flight.
  if (hoverCapable && state.hovered !== element && state.pinned !== element) return;

  const overrides = clean({
    finish: element.getAttribute('data-ilm-finish') || undefined,
    lens: element.getAttribute('data-ilm-lens') || undefined,
  });
  if (Object.keys(overrides).length) viewer.setOptions(overrides);

  viewer.show(element, card.id, profile);
  element.classList.add(`${CLASS}--active`);
  if (card.badge) card.badge.setAttribute('aria-pressed', 'true');
}

function deactivate(element) {
  const card = state.cards.get(element);
  element.classList.remove(`${CLASS}--active`);
  if (card?.badge) card.badge.setAttribute('aria-pressed', 'false');
  if (state.viewer) state.viewer.hide();
}

function onPointerEnter(event) {
  if (!hoverCapable) return;
  const element = event.currentTarget;
  state.hovered = element;
  prefetchQueued = true;      // intent is explicit now; skip the idle wait
  activate(element);
}

function onPointerLeave(event) {
  if (!hoverCapable) return;
  const element = event.currentTarget;
  if (state.hovered === element) state.hovered = null;
  deactivate(element);
}

function onBadgeClick(event) {
  event.preventDefault();
  event.stopPropagation();
  const element = event.currentTarget.closest(`[${ATTR}]`);
  if (!element) return;
  if (state.pinned === element) {
    state.pinned = null;
    deactivate(element);
  } else {
    if (state.pinned) deactivate(state.pinned);
    state.pinned = element;
    activate(element);
  }
}

// ------------------------------------------------------------------ set-up --

function injectStyle() {
  if (document.getElementById('ilm-3d-style')) return;
  const style = document.createElement('style');
  style.id = 'ilm-3d-style';
  style.textContent = STYLE;
  document.head.appendChild(style);
}

let observer = null;
function ensureObserver() {
  if (observer || !window.IntersectionObserver) return observer;
  observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      // Only cards actually on screen are eligible, and the first one to
      // appear is what triggers the lazy load.
      prefetch();
    }
  }, { rootMargin: '150px' });
  return observer;
}

function addCard(element) {
  if (state.cards.has(element)) return;
  const id = element.getAttribute(ATTR);
  if (!id) return;

  element.classList.add(`${CLASS}--host`);
  // Do not assume the card is positioned. Promoting a static element to
  // relative is a layout no-op but gives the badge something to anchor to.
  if (getComputedStyle(element).position === 'static') {
    element.style.position = 'relative';
  }

  const badge = document.createElement('button');
  badge.type = 'button';
  badge.className = BADGE_CLASS;
  badge.textContent = '3D';
  badge.setAttribute('aria-pressed', 'false');
  badge.setAttribute('aria-label',
    `Show a three-dimensional view of profile ${id}, so its shape reads the way it looks in reality`);
  badge.addEventListener('click', onBadgeClick);
  element.appendChild(badge);

  const scale = document.createElement('span');
  scale.className = SCALE_CLASS;
  scale.setAttribute('aria-hidden', 'true');
  if (state.core) scale.textContent = `grid ${state.core.GRID_SPACING_MM} mm`;
  element.appendChild(scale);

  element.addEventListener('pointerenter', onPointerEnter);
  element.addEventListener('pointerleave', onPointerLeave);
  badge.addEventListener('focus', () => { state.hovered = element; activate(element); });
  badge.addEventListener('blur', () => {
    if (state.pinned !== element) { state.hovered = null; deactivate(element); }
  });

  state.cards.set(element, { id, badge, scale });
  ensureObserver()?.observe(element);
}

function scan() {
  let found = 0;
  for (const element of document.querySelectorAll(config.selector)) {
    if (!state.cards.has(element)) found++;
    addCard(element);
  }
  if (found) log(`found ${found} new card(s), ${state.cards.size} total`);
  return found;
}

let rescanTimer = null;
function scheduleScan() {
  if (rescanTimer) return;
  rescanTimer = setTimeout(() => {
    rescanTimer = null;
    // Drop cards Webflow has removed from the DOM.
    for (const element of [...state.cards.keys()]) {
      if (!element.isConnected) state.cards.delete(element);
    }
    scan();
  }, 120);
}

function start() {
  try {
    injectStyle();
    scan();
    // Webflow CMS Collection Lists render after DOMContentLoaded, and the
    // Designer re-renders constantly, so a one-shot scan is not enough.
    if (window.MutationObserver) {
      new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true });
    }
  } catch (err) {
    console.warn('[ilm-viewer] setup failed:', err.message);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start, { once: true });
} else {
  start();
}

// ------------------------------------------------------------- public API --

window.ilmViewer = {
  version: '0.1.0',
  config,
  refresh: scan,
  preload: ensureLoaded,
  get viewer() { return state.viewer; },
  get profiles() { return state.profiles; },
  get cardCount() { return state.cards.size; },
  setOptions(patch) {
    Object.assign(config.options, patch);
    if (state.viewer) state.viewer.setOptions(patch);
  },
  stats() {
    return state.viewer ? { ...state.viewer.stats, cards: state.cards.size } : null;
  },
  on(fn) {
    state.listeners.push(fn);
    return () => {
      const i = state.listeners.indexOf(fn);
      if (i !== -1) state.listeners.splice(i, 1);
    };
  },
};
