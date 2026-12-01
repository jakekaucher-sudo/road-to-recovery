/*
 * Panel tests. Opens the real panel page in Chromium with the real engine
 * behind it; only Premiere itself is replaced by a stand-in.
 * Needs Playwright and ffmpeg; skips itself when either is missing.
 * Set FU_SHOTS=<folder> to keep screenshots.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const engine = require('../extension/engine/engine.js');

let chromium = null;
try { chromium = require('playwright').chromium; } catch (e) { /* not installed */ }
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const live = { skip: !chromium ? 'Playwright is not installed' : !hasFfmpeg ? 'ffmpeg is not installed' : false, timeout: 180000 };

const PAGE = 'file://' + path.join(__dirname, '..', 'extension', 'index.html');
const SHOTS = process.env.FU_SHOTS || '';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'faithful-panel-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// The page-side half of the bridge: same shape as the backend the panel
// builds for itself inside Premiere.
function pageBackend(options) {
  const call = (name, ...args) => window.__fuCall(name, args);
  const listeners = {};
  let runs = 0;
  window.__fuProgress = (id, p) => { if (listeners[id]) listeners[id](p); };
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  window.__fuBackend = {
    platform: options.platform,
    options: options.options,
    getContext: () => call('getContext'),
    importResult: (a) => call('importResult', a),
    findFfmpeg: (o) => call('findFfmpeg', o),
    probe: (t, f) => call('probe', t, f),
    plan: (t, i, o) => call('plan', t, i, o),
    run: (t, job, onProgress) => {
      const id = ++runs;
      listeners[id] = onProgress;
      return {
        promise: call('run', id, t, job).then((r) => {
          if (r.error) { const e = new Error(r.error); e.cancelled = r.cancelled; throw e; }
          return r;
        }),
        cancel: () => call('cancel', id)
      };
    },
    preview: (t, i, o) => call('preview', t, i, o),
    thumbnail: (t, i, o) => call('thumbnail', t, i, o),
    computeSize: (w, h, target) => {
      const t = options.options.TARGETS[target];
      let f = t.factor;
      if (!f) {
        let bw = t.w, bh = t.h;
        if ((h > w) !== (bh > bw)) { const x = bw; bw = bh; bh = x; }
        f = Math.min(bw / w, bh / h);
      }
      const ow = even(w * f), oh = even(h * f);
      return { width: ow, height: oh, factor: f, upscales: ow > w || oh > h };
    },
    dirname: (p) => p.replace(/[\\/][^\\/]*$/, ''),
    join: (...parts) => parts.join('/'),
    ensureDir: (d) => call('ensureDir', d),
    tmpDir: () => call('tmpDir'),
    remove: (f) => { call('remove', f); },
    fileUrl: (p) => 'file://' + p,
    chooseFolder: () => Promise.resolve(null),
    chooseFile: () => Promise.resolve(null)
  };
}

async function openPanel(browser, premiere, opts) {
  opts = opts || {};
  const page = await browser.newPage({ viewport: { width: 380, height: 980 }, deviceScaleFactor: opts.scale || 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const tasks = {};
  const api = {
    getContext: async () => premiere.context(),
    importResult: async (a) => premiere.importResult(a),
    findFfmpeg: async (o) => (opts.noFfmpeg ? null : engine.findFfmpeg(o)),
    probe: (t, f) => engine.probe(t, f),
    plan: async (t, i, o) => engine.plan(t, i, o),
    run: async (id, t, job) => {
      tasks[id] = engine.run(t, job, (p) => { page.evaluate(([i, q]) => window.__fuProgress(i, q), [id, p]).catch(() => {}); });
      try { return await tasks[id].promise; } catch (e) { return { error: e.message, cancelled: !!e.cancelled }; }
    },
    cancel: async (id) => { if (tasks[id]) tasks[id].cancel(); },
    preview: (t, i, o) => engine.preview(t, i, o),
    thumbnail: (t, i, o) => engine.thumbnail(t, i, o),
    ensureDir: async (d) => { fs.mkdirSync(d, { recursive: true }); return d; },
    tmpDir: async () => { const d = path.join(tmp, 'preview'); fs.mkdirSync(d, { recursive: true }); return d; },
    remove: async (f) => engine.removeQuietly(f)
  };
  await page.exposeFunction('__fuCall', (name, args) => api[name](...args));
  await page.addInitScript(pageBackend, {
    platform: opts.platform || 'darwin',
    options: JSON.parse(JSON.stringify({ DETAIL: engine.DETAIL, TARGETS: engine.TARGETS, CODECS: engine.CODECS }))
  });
  await page.goto(PAGE);
  return { page, errors };
}

function makeSource(name, size, seconds) {
  const file = path.join(tmp, name);
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    `testsrc2=size=${size}:rate=25:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=duration=${seconds}`,
    '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return file;
}

function fakePremiere(clips, extra) {
  const state = Object.assign({ clips, imports: [], placed: true }, extra || {});
  state.context = () => ({
    ok: true, clips: state.clips, skipped: state.skipped || 0, projectPath: path.join(tmp, 'project', 'film.prproj'),
    sequence: { id: 'seq-1', name: 'Main', width: 3840, height: 2160 }, playhead: 11
  });
  state.importResult = (a) => {
    state.imports.push(a);
    return { ok: true, imported: true, placed: !!a.place && state.placed, track: a.track + 1, note: '' };
  };
  return state;
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
}

test('panel: lists the selection, previews, upscales and hands the result to Premiere', live, async () => {
  const src = makeSource('A001_C003.mp4', '640x360', 4);
  const premiere = fakePremiere([
    { from: 'timeline', name: 'A001_C003.mp4', path: src, nodeId: 'ti1', track: 0,
      inSec: 1.2, outSec: 2.4, startSec: 10, endSec: 11.2, speed: 1, reversed: false }
  ]);
  const browser = await chromium.launch();
  try {
    const { page, errors } = await openPanel(browser, premiere, { scale: SHOTS ? 2 : 1 });
    await page.waitForFunction(() => /640×360 → 3840×2160/.test(document.getElementById('sel-list').textContent));
    assert.strictEqual(await page.textContent('#sel-title'), '1 clip selected');
    assert.strictEqual(await page.isHidden('#setup'), true);
    assert.strictEqual(await page.isEnabled('#go'), true);

    // 2x is the quick option for a test: 640x360 -> 1280x720.
    await page.click('#target button[data-value="2x"]');
    await page.waitForFunction(() => /→ 1280×720/.test(document.getElementById('sel-list').textContent));
    assert.strictEqual(await page.getAttribute('#target button[data-value="2x"]', 'aria-checked'), 'true');

    await page.click('#preview-btn');
    await page.waitForFunction(() => {
      const a = document.getElementById('img-after'), b = document.getElementById('img-before'), t = document.getElementById('thumb-img');
      return a.complete && a.naturalWidth > 0 && b.complete && b.naturalWidth > 0 && t.complete && t.naturalWidth > 0;
    });
    const dims = await page.evaluate(() => {
      const a = document.getElementById('img-after'), b = document.getElementById('img-before');
      return [a.naturalWidth, a.naturalHeight, b.naturalWidth, b.naturalHeight, a.clientWidth, document.getElementById('compare').clientWidth,
        document.documentElement.scrollWidth, window.innerWidth];
    });
    assert.deepStrictEqual(dims.slice(0, 2), dims.slice(2, 4), 'before and after are the same size');
    assert.strictEqual(dims[4], dims[0], 'shown at actual pixels');
    assert.ok(dims[5] <= dims[0], 'the comparison never spills past its image');
    assert.ok(dims[6] <= dims[7], 'no sideways scrolling');
    const box = await page.locator('#compare').boundingBox();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height / 2);
    await page.mouse.up();
    assert.strictEqual(await page.getAttribute('#compare', 'aria-valuenow'), '25');
    await shot(page, 'panel-preview.png');

    // Click another area of the small frame; the preview follows.
    const before = await page.getAttribute('#img-after', 'src');
    const thumb = await page.locator('#thumb').boundingBox();
    await page.mouse.click(thumb.x + thumb.width * 0.9, thumb.y + thumb.height * 0.2);
    await page.waitForFunction((old) => document.getElementById('img-after').getAttribute('src') !== old, before);

    await page.click('#go');
    await page.waitForFunction(() => /^Done/.test(document.getElementById('status').textContent), null, { timeout: 120000 });
    await shot(page, 'panel-done.png');
    assert.match(await page.textContent('#jobs .job-state'), /on V2/);
    assert.strictEqual(await page.isHidden('#cancel'), true);

    assert.strictEqual(premiere.imports.length, 1);
    const a = premiere.imports[0];
    assert.strictEqual(a.place, true);
    assert.strictEqual(a.sequenceId, 'seq-1');
    assert.strictEqual(a.startSec, 10);
    assert.strictEqual(a.sizeRatio, 0.5);
    assert.ok(Math.abs(a.inOffset - 1) < 1e-6, 'one second of spare footage before the cut: ' + a.inOffset);
    assert.ok(Math.abs(a.outOffset - 2.2) < 1e-6, 'out point follows: ' + a.outOffset);
    assert.ok(a.path.startsWith(path.join(tmp, 'project', 'Faithful Upscale')), 'saved beside the project: ' + a.path);

    const tools = await engine.findFfmpeg();
    const out = await engine.probe(tools, a.path);
    assert.deepStrictEqual([out.width, out.height, out.codec], [1280, 720, 'prores']);
    assert.strictEqual(out.audio.length, 0, 'a copy placed on the timeline is picture only');
    assert.strictEqual(out.frames, 80, '0.2 s to 3.4 s of the source at 25 fps');
    assert.deepStrictEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('panel: explains what to install when ffmpeg is missing', live, async () => {
  const browser = await chromium.launch();
  try {
    const { page, errors } = await openPanel(browser, fakePremiere([]), { noFfmpeg: true, platform: 'win32', scale: SHOTS ? 2 : 1 });
    await page.waitForSelector('#setup:not([hidden])');
    assert.strictEqual(await page.isVisible('#setup-win'), true);
    assert.strictEqual(await page.isHidden('#setup-mac'), true);
    assert.strictEqual(await page.isDisabled('#go'), true);
    assert.strictEqual(await page.textContent('#sel-title'), 'Nothing selected');
    await page.click('#setup-retry');
    await page.waitForFunction(() => /Still not found/.test(document.getElementById('setup-msg').textContent));
    await shot(page, 'panel-setup.png');
    assert.deepStrictEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('panel: skips clips that are already large, imports bin clips, and can be cancelled', live, async () => {
  const big = makeSource('already4k.mp4', '3840x2160', 1);
  const small = makeSource('B002.mp4', '1280x720', 30);
  const premiere = fakePremiere([
    { from: 'bin', name: 'already4k.mp4', path: big },
    { from: 'bin', name: 'B002.mp4', path: small },
    { from: 'bin', name: 'missing.mp4', path: path.join(tmp, 'missing.mp4') }
  ], { skipped: 1 });
  const browser = await chromium.launch();
  try {
    const { page, errors } = await openPanel(browser, premiere);
    await page.waitForFunction(() => {
      const t = document.getElementById('sel-list').textContent;
      return /already this large/.test(t) && /1280×720 → 3840×2160/.test(t) && /can’t read/.test(t);
    });
    assert.match(await page.textContent('#sel-note'), /1 selected item left out/);
    assert.match(await page.textContent('#after-hint'), /Project panel/);
    assert.strictEqual(await page.isHidden('#range-field'), true, 'no timeline clips, so no range choice');
    assert.strictEqual((await page.textContent('#go')).trim(), 'Upscale');

    await page.click('#go');
    await page.waitForSelector('#cancel:not([hidden])');
    await page.waitForFunction(() => /%/.test(document.querySelector('#jobs .job-state').textContent), null, { timeout: 60000 });
    assert.strictEqual(await page.isDisabled('#go'), true);
    await page.click('#cancel');
    await page.waitForFunction(() => /^Cancelled/.test(document.getElementById('status').textContent), null, { timeout: 30000 });
    assert.strictEqual(premiere.imports.length, 0);
    const left = fs.readdirSync(path.join(tmp, 'project', 'Faithful Upscale')).filter((f) => /^B002/.test(f));
    assert.deepStrictEqual(left, [], 'the half-written file is removed');
    assert.strictEqual(await page.isEnabled('#go'), true);
    assert.deepStrictEqual(errors, []);
  } finally {
    await browser.close();
  }
});
