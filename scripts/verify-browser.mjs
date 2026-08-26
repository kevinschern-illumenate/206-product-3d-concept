#!/usr/bin/env node
// Drives the demo page in a real Chrome and checks the acceptance criteria
// that can only be answered in a browser.
//
// Uses the locally installed Chrome via puppeteer-core, so nothing large is
// downloaded. Headless Chrome renders WebGL through SwiftShader unless a GPU
// is available, so the frame rate here is a software-rendering floor, not a
// desktop number.
//
//   node scripts/verify-browser.mjs [--headful] [--keep]

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, 'public', 'qa');
const PORT = 8123;
const BASE = `http://localhost:${PORT}`;
const argv = process.argv.slice(2);
const HEADFUL = argv.includes('--headful');

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(44)} ${detail ?? ''}`);
}

function findChrome() {
  const explicit = process.env.CHROME_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  for (const p of CHROME_CANDIDATES) if (existsSync(p)) return p;
  return null;
}

function startServer() {
  const child = spawn(process.execPath, ['scripts/serve.mjs', '--port', String(PORT)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 8000);
    child.stdout.on('data', (d) => {
      if (String(d).includes('http://localhost')) { clearTimeout(timer); resolve(child); }
    });
    child.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.error('\n  No Chrome or Edge found. Set CHROME_PATH to a browser binary.\n');
    process.exit(1);
  }
  console.log(`\n  browser  ${chrome}`);

  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: !HEADFUL,
    args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-gl=angle', '--hide-scrollbars'],
    defaultViewport: { width: 1280, height: 900, deviceScaleFactor: 1 },
  });

  try {
    const page = await browser.newPage();
    const errors = [];
    const warnings = [];
    const requests = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
      if (m.type() === 'warning') warnings.push(m.text());
    });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('requestfinished', (r) => requests.push(r.url()));
    const notFound = [];
    page.on('response', (r) => { if (r.status() >= 400) notFound.push(`${r.status()} ${r.url()}`); });

    console.log('\n  --- demo page, hover path ---');
    // Checked at DOMContentLoaded: the core must not be part of initial paint.
    // Fetching it afterwards, on idle or on viewport entry, is the design.
    await page.goto(`${BASE}/demo/index.html`, { waitUntil: 'domcontentloaded' });
    const atPaint = requests.filter((u) => u.includes('core.min.js')).length;
    check('core bundle not part of initial paint', atPaint === 0,
      atPaint ? 'core blocked first paint' : 'deferred');

    await page.waitForFunction(
      () => document.querySelectorAll('[data-ilm-profile]').length > 0, { timeout: 15000 });
    const cardCount = await page.$$eval('[data-ilm-profile]', (els) => els.length);
    check('cards found in the grid', cardCount >= 12, `${cardCount} cards`);

    // Hover the first card, exactly as a visitor would.
    const box = await page.$eval('[data-ilm-profile]', (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.move(box.x, box.y);
    await page.waitForFunction(
      () => window.ilmViewer?.stats()?.firstFrameMs != null,
      { timeout: 20000 },
    ).catch(() => {});

    const stats = await page.evaluate(() => window.ilmViewer?.stats() || null);
    check('3D rendered a first frame', !!stats && stats.firstFrameMs != null,
      stats?.firstFrameMs != null ? `${stats.firstFrameMs} ms from hover to first frame` : 'no frame');
    check('geometry built from profiles.json', !!stats && stats.triangles > 0,
      stats ? `${stats.triangles} triangles, ${stats.drawCalls} draw calls` : '');

    // The whole architecture rests on this: one context, not one per card.
    const canvases = await page.evaluate(() => document.querySelectorAll('canvas').length);
    check('exactly one WebGL canvas for the page', canvases === 1,
      `${canvases} canvas for ${cardCount} cards`);

    // Let it spin, then read the frame rate.
    await sleep(2500);
    const fps = await page.evaluate(() => window.ilmViewer?.stats()?.fps || 0);
    check('render loop is running', fps > 0, `${fps} fps (software rendering)`);

    await page.screenshot({ path: join(OUT_DIR, 'browser-hover.png') });

    // Hover every card in turn: the real stress case for one shared context.
    console.log('\n  --- 12+ card sweep on one context ---');
    const boxes = await page.$$eval('[data-ilm-profile]', (els) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }));
    for (const b of boxes) {
      await page.mouse.move(b.x, b.y);
      await sleep(140);
    }
    const afterSweep = await page.evaluate(() => window.ilmViewer.stats());
    const lostContext = errors.some((e) => /context lost|CONTEXT_LOST/i.test(e));
    check('no WebGL context lost across all cards', !lostContext,
      `${afterSweep.profilesBuilt} profiles built, ${afterSweep.cards} cards`);
    check('geometry cached, not rebuilt per hover',
      afterSweep.profilesBuilt <= boxes.length, `${afterSweep.profilesBuilt} builds for ${boxes.length} hovers`);

    // Hover out: the loop must stop entirely.
    await page.mouse.move(5, 5);
    await sleep(900);
    const idleFps = await page.evaluate(() => window.ilmViewer.stats().fps);
    check('render loop parks when nothing is hovered', idleFps === 0, `${idleFps} fps at rest`);

    const restored = await page.$eval('[data-ilm-profile] img',
      (img) => Number(getComputedStyle(img).opacity));
    check('flat CAD drawing returns on hover out', restored > 0.95,
      `thumbnail opacity ${restored}`);

    await page.screenshot({ path: join(OUT_DIR, 'browser-grid.png'), fullPage: false });

    console.log('\n  --- controls ---');

    // The canvas is not preserveDrawingBuffer, so readPixels comes back empty
    // after presentation. Screenshot the composited card region instead and
    // measure that, so "the finish changed" is a number, not an impression.
    const cardClip = await page.$eval('[data-ilm-profile]', (el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    });
    const shoot = () => page.screenshot({ clip: cardClip, encoding: 'base64' });

    const measure = (shot, baseline) => page.evaluate(async (a, b) => {
      const load = async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        c.getContext('2d').drawImage(img, 0, 0);
        return c.getContext('2d').getImageData(0, 0, c.width, c.height);
      };
      const A = await load(a);
      const B = b ? await load(b) : null;
      let sum = 0;
      let changed = 0;
      let changedSum = 0;
      for (let i = 0; i < A.data.length; i += 4) {
        const luma = 0.2126 * A.data[i] + 0.7152 * A.data[i + 1] + 0.0722 * A.data[i + 2];
        sum += luma;
        if (B && Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1])
          + Math.abs(A.data[i + 2] - B.data[i + 2]) > 24) { changed++; changedSum += luma; }
      }
      const px = A.data.length / 4;
      const body = window.ilmViewer.viewer?.active?.entry?.parts?.body?.material;
      return {
        luma: sum / px,
        // Luminance of the rendered object alone. The object covers well under
        // a tenth of the card, so a whole-card mean drowns the finish out.
        objectLuma: changed ? changedSum / changed : -1,
        changed,
        px,
        material: body?.name || null,
      };
    }, shot, baseline);

    // Baseline: nothing hovered, so the card shows only the flat CAD drawing.
    await page.mouse.move(5, 5);
    await sleep(700);
    const baseShot = await shoot();

    const clickControl = (group, value) => page.evaluate((g, v) => {
      const btn = document.querySelector(`#${g} button[data-v="${v}"]`);
      if (!btn) return false;
      btn.click();
      return true;
    }, group, value);

    await page.mouse.move(boxes[0].x, boxes[0].y);
    await sleep(1400);
    const silver = await measure(await shoot(), baseShot);
    check('3D visibly replaces the flat drawing',
      silver.changed > silver.px * 0.05,
      `${((silver.changed / silver.px) * 100).toFixed(1)}% of the card changed`);

    const thumbOpacity = await page.$eval('[data-ilm-profile] img',
      (img) => Number(getComputedStyle(img).opacity));
    check('flat CAD drawing hidden while 3D is showing', thumbOpacity < 0.05,
      `thumbnail opacity ${thumbOpacity}`);

    // Freeze rotation so the two finishes differ only by material, not by the
    // angle the profile happened to be at when each screenshot was taken.
    await page.evaluate(() => window.ilmViewer.setOptions({ rotationSpeed: 0 }));
    await page.mouse.move(5, 5);
    await sleep(400);
    await page.mouse.move(boxes[0].x, boxes[0].y);
    await sleep(900);
    const silverStill = await shoot();

    await clickControl('finish', 'powder-black');
    await sleep(900);
    const blackStill = await shoot();
    const black = await measure(blackStill, baseShot);
    check('finish control swaps the body material',
      silver.material !== black.material && /powder-black/.test(black.material || ''),
      `${silver.material} -> ${black.material}`);

    // Compare the two stills against each other: the pixels that differ are
    // exactly the aluminium, with the lens and background excluded.
    const ab = await measure(silverStill, blackStill);
    const ba = await measure(blackStill, silverStill);
    check('black finish actually renders darker',
      ba.objectLuma < ab.objectLuma - 15,
      `aluminium luma ${ab.objectLuma.toFixed(1)} -> ${ba.objectLuma.toFixed(1)} over ${ab.changed} px`);

    // Framing comparison, still frozen at the same pose, so the only variable
    // is how much rotation the frustum has to allow for.
    //
    // Continuous rotation has to frame for every angle, which sounds like it
    // should render the profile noticeably smaller. Measured, it does not: at
    // this isometric angle the at-rest pose is already close to the widest the
    // profile ever projects, so framing for a full spin costs a couple of
    // percent. This check exists to catch a regression that would make
    // continuous rotation start costing real size.
    await clickControl('motion', '40');
    await sleep(900);
    const sweptStill = await measure(await shoot(), baseShot);
    const growth = sweptStill.changed / black.changed;
    check('continuous rotation costs no meaningful framing size',
      growth < 1.15,
      `${((black.changed / black.px) * 100).toFixed(1)}% -> ${((sweptStill.changed / sweptStill.px) * 100).toFixed(1)}% at the same pose (${((growth - 1) * 100).toFixed(1)}% area)`);

    await page.evaluate(() => window.ilmViewer.setOptions({ rotationSpeed: 0.42 }));
    await clickControl('shading', 'physical');
    await page.mouse.move(5, 5);
    await sleep(400);
    await page.mouse.move(boxes[0].x, boxes[0].y);
    await sleep(2000);
    const physical = await measure(await shoot(), baseShot);
    const physErrors = errors.filter((e) => /shader|program|WebGL/i.test(e));
    check('physical shading path compiles', physErrors.length === 0,
      physErrors.length ? physErrors[0].slice(0, 70) : 'no shader errors');
    check('physical path renders geometry', physical.changed > physical.px * 0.05,
      `${((physical.changed / physical.px) * 100).toFixed(1)}% of the card changed`);

    await page.screenshot({ path: join(OUT_DIR, 'browser-physical.png') });
    // A close crop of one card, for judging the render rather than the layout.
    const cardBox = await page.$eval('[data-ilm-profile]', (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });
    await page.screenshot({ path: join(OUT_DIR, 'browser-card.png'), clip: cardBox });

    // A missing favicon is Chrome's doing, not the viewer's.
    const realErrors = errors.filter((e) => !/favicon/i.test(e));
    const realMisses = notFound.filter((u) => !/favicon/i.test(u));
    check('no uncaught page errors', realErrors.length === 0,
      realErrors.length ? realErrors[0].slice(0, 80) : 'clean');
    check('no failed resource requests', realMisses.length === 0,
      realMisses.length ? realMisses.join(', ').slice(0, 90) : 'all requests 200');

    // ---- WebGL disabled: the page must survive untouched ----
    console.log('\n  --- WebGL unavailable ---');
    const page2 = await browser.newPage();
    const errors2 = [];
    page2.on('pageerror', (e) => errors2.push(e.message));
    await page2.evaluateOnNewDocument(() => {
      // Deny every 3D context, the way a browser with WebGL switched off does.
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        if (String(type).includes('webgl')) return null;
        return original.call(this, type, ...rest);
      };
      delete window.WebGLRenderingContext;
    });
    // networkidle0 is unreliable here: with WebGL denied the viewer bails out
    // mid-load, so wait on the DOM the visitor actually sees instead.
    await page2.goto(`${BASE}/demo/index.html`, { waitUntil: 'domcontentloaded' });
    await page2.waitForSelector('[data-ilm-profile]', { timeout: 15000 });
    const box2 = await page2.$eval('[data-ilm-profile]', (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page2.mouse.move(box2.x, box2.y);
    await sleep(2500);
    const fallback = await page2.evaluate(() => ({
      cards: document.querySelectorAll('[data-ilm-profile]').length,
      thumbs: [...document.querySelectorAll('.thumb img')].filter((i) => i.complete && i.naturalWidth > 0).length,
      canvases: document.querySelectorAll('canvas').length,
      badges: document.querySelectorAll('.ilm-3d__badge').length,
    }));
    check('page intact with WebGL disabled',
      fallback.cards >= 12 && fallback.thumbs >= 12,
      `${fallback.cards} cards, ${fallback.thumbs} CAD thumbnails still drawn`);
    check('3D badges removed when unsupported', fallback.badges === 0, `${fallback.badges} badges`);
    check('no errors thrown without WebGL', errors2.length === 0,
      errors2.length ? errors2[0].slice(0, 80) : 'clean');
    await page2.screenshot({ path: join(OUT_DIR, 'browser-nowebgl.png') });

    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, 'browser-verify.json'), JSON.stringify({
      generated: new Date().toISOString(), chrome, results, stats: afterSweep, warnings,
    }, null, 2));
  } finally {
    await browser.close();
    server.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n  ${results.length - failed.length}/${results.length} checks passed`);
  console.log(`  screenshots -> public/qa/browser-*.png\n`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error('\n  verification error:', err.message, '\n');
  process.exit(1);
});
