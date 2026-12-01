/*
 * Host script tests. host.jsx is ExtendScript and normally runs inside
 * Premiere Pro; here it runs against a small stand-in for Premiere's object
 * model so its logic can be checked without the application.
 * These tests cannot prove Premiere itself behaves as documented.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'extension', 'host', 'host.jsx'), 'utf8');

// Premiere's collections are indexed like arrays but report their size
// through numItems / numTracks / numSequences. This one stays live as the
// underlying list changes.
function collection(items, countName) {
  return new Proxy({ _items: items }, {
    get(target, key) {
      if (key === countName) return items.length;
      if (typeof key === 'string' && /^\d+$/.test(key)) return items[Number(key)];
      return target[key];
    }
  });
}

let nextId = 1;
const time = (s) => ({ seconds: s, ticks: String(Math.round(s * 254016000000)) });

function projectItem(name, mediaPath, type) {
  const children = [];
  const item = {
    name, type: type || 1, nodeId: 'pi' + (nextId++),
    children: collection(children, 'numItems'),
    _children: children, _in: null, _out: null, _log: [],
    getMediaPath: () => mediaPath,
    isSequence: () => mediaPath === null,
    setInPoint(s, t) { item._in = s; item._log.push(['in', s, t]); },
    setOutPoint(s, t) { item._out = s; item._log.push(['out', s, t]); },
    clearInPoint() { item._in = null; },
    clearOutPoint() { item._out = null; },
    createBin(binName) { const b = projectItem(binName, '', 2); children.push(b); return b; }
  };
  return item;
}

function motion(scale, varying) {
  const prop = (value) => ({
    _value: value,
    isTimeVarying: () => !!varying,
    getValue() { return this._value; },
    setValue(v) { this._value = v; }
  });
  return { matchName: 'AE.ADBE Motion', properties: collection([prop([0.5, 0.5]), prop(scale)], 'numItems') };
}

function trackItem(o) {
  return Object.assign({
    name: 'clip', nodeId: 'ti' + (nextId++), mediaType: 'Video', type: 1,
    inPoint: time(o.in || 0), outPoint: time(o.out || 0), start: time(o.start || 0), end: time(o.end || 0),
    getSpeed: () => o.speed || 1, isSpeedReversed: () => (o.reversed ? 1 : 0),
    isAdjustmentLayer: () => !!o.adjustment,
    components: collection([{ matchName: 'AE.ADBE Opacity', properties: collection([], 'numItems') }, motion(o.scale || 100, o.varying)], 'numItems')
  }, o.props || {});
}

function track() {
  const clips = [];
  const t = {
    clips: collection(clips, 'numItems'), _clips: clips, _calls: [],
    overwriteClip(item, when) {
      t._calls.push([item, when]);
      const length = (item._out !== null ? item._out : 10) - (item._in || 0);
      clips.push(trackItem({ start: when, end: when + length, in: item._in || 0, out: (item._in || 0) + length,
        props: { name: item.name, projectItem: item } }));
      return true;
    }
  };
  return t;
}

function premiere() {
  const root = projectItem('root', '', 3);
  const tracks = [track(), track(), track()];
  const seq = {
    sequenceID: 'seq-1', name: 'Main', frameSizeHorizontal: 3840, frameSizeVertical: 2160,
    videoTracks: collection(tracks, 'numTracks'),
    getPlayerPosition: () => time(12.5),
    _selection: [],
    getSelection() { return seq._selection; }
  };
  const app = {
    version: '25.0',
    project: {
      path: '/Volumes/Work/Film/film.prproj', rootItem: root, activeSequence: seq,
      sequences: collection([seq], 'numSequences'),
      importFiles(paths, suppress, bin) {
        paths.forEach((p) => bin._children.push(projectItem(path.basename(p), p)));
        return true;
      }
    },
    _projectSelection: [],
    getCurrentProjectViewSelection() { return app._projectSelection; }
  };
  const sandbox = { app, $: {} };
  vm.runInNewContext(SOURCE, sandbox);
  const host = sandbox.$._FU_;
  return {
    app, seq, tracks, root,
    context: () => JSON.parse(host.getContext()),
    importResult: (a) => JSON.parse(host.importResult(JSON.stringify(a)))
  };
}

function addClip(p, trackIndex, o) {
  const item = projectItem(o.name || 'A001.mov', o.path === undefined ? '/media/A001.mov' : o.path);
  const clip = trackItem(Object.assign({}, o, { props: Object.assign({ name: item.name, projectItem: item }, o.props) }));
  p.tracks[trackIndex]._clips.push(clip);
  return clip;
}

test('context: reports the selected video clips with their source range', () => {
  const p = premiere();
  const clip = addClip(p, 0, { in: 4, out: 9, start: 10, end: 15 });
  const audio = trackItem({ props: { mediaType: 'Audio', type: 2, projectItem: clip.projectItem } });
  p.seq._selection = [clip, audio, clip];
  const ctx = p.context();
  assert.strictEqual(ctx.ok, true);
  assert.strictEqual(ctx.clips.length, 1, 'audio half and the duplicate are dropped');
  assert.deepStrictEqual(
    { from: ctx.clips[0].from, path: ctx.clips[0].path, track: ctx.clips[0].track, inSec: ctx.clips[0].inSec,
      outSec: ctx.clips[0].outSec, startSec: ctx.clips[0].startSec, endSec: ctx.clips[0].endSec, speed: ctx.clips[0].speed },
    { from: 'timeline', path: '/media/A001.mov', track: 0, inSec: 4, outSec: 9, startSec: 10, endSec: 15, speed: 1 });
  assert.strictEqual(ctx.sequence.id, 'seq-1');
  assert.strictEqual(ctx.playhead, 12.5);
  assert.strictEqual(ctx.projectPath, '/Volumes/Work/Film/film.prproj');
});

test('context: items without a video file are counted, not listed', () => {
  const p = premiere();
  const title = addClip(p, 0, { path: '', name: 'Title' });
  const adj = addClip(p, 1, { adjustment: true });
  p.seq._selection = [title, adj];
  const ctx = p.context();
  assert.strictEqual(ctx.clips.length, 0);
  assert.strictEqual(ctx.skipped, 2);
});

test('context: falls back to the Project panel selection', () => {
  const p = premiere();
  p.app._projectSelection = [projectItem('B002.mp4', 'C:\\Footage\\B002 "take".mp4'), projectItem('Seq', null)];
  const ctx = p.context();
  assert.strictEqual(ctx.clips.length, 1);
  assert.strictEqual(ctx.clips[0].from, 'bin');
  assert.strictEqual(ctx.clips[0].path, 'C:\\Footage\\B002 "take".mp4', 'backslashes and quotes survive the trip');
  assert.strictEqual(ctx.skipped, 1);
});

test('context: no sequence and nothing selected is fine', () => {
  const p = premiere();
  p.app.project.activeSequence = 0;
  const ctx = p.context();
  assert.strictEqual(ctx.ok, true);
  assert.strictEqual(ctx.sequence, null);
  assert.deepStrictEqual(ctx.clips, []);
});

test('import: creates the bin once and imports into it', () => {
  const p = premiere();
  const a = p.importResult({ path: '/out/A001_upscaled.mov', binName: 'Faithful Upscale', place: false });
  const b = p.importResult({ path: '/out/B002_upscaled.mov', binName: 'Faithful Upscale', place: false });
  assert.deepStrictEqual([a.imported, a.placed, b.imported], [true, false, true]);
  const bins = p.root._children.filter((c) => c.type === 2);
  assert.strictEqual(bins.length, 1);
  assert.strictEqual(bins[0]._children.length, 2);
});

test('place: goes on the first free track above, lined up, same size on screen', () => {
  const p = premiere();
  const clip = addClip(p, 0, { in: 4, out: 9, start: 10, end: 15, scale: 200 });
  addClip(p, 1, { start: 12, end: 20, name: 'in the way' });
  const res = p.importResult({
    path: '/out/A001_upscaled.mov', binName: 'Faithful Upscale', place: true, sequenceId: 'seq-1',
    track: 0, startSec: 10, endSec: 15, inOffset: 1, outOffset: 6, sizeRatio: 0.5, matchSize: true, origNodeId: clip.nodeId
  });
  assert.strictEqual(res.placed, true);
  assert.strictEqual(res.track, 2, 'V2 is busy over that range, so V3 is used');
  const call = p.tracks[2]._calls[0];
  assert.strictEqual(call[1], 10, 'placed at the original clip\'s start, in seconds');
  assert.deepStrictEqual(call[0]._log, [['in', 1, 4], ['out', 6, 4]]);
  const placed = p.tracks[2]._clips[0];
  assert.strictEqual(placed.end.seconds - placed.start.seconds, 5);
  assert.strictEqual(res.scale, 100, '200% on a 1080p clip becomes 100% on its 4K copy');
  assert.strictEqual(placed.components[1].properties[1]._value, 100);
  assert.strictEqual(p.tracks[0]._clips.length, 1, 'the original is untouched');
  assert.strictEqual(call[0]._in, null, 'in/out marks are cleared from the bin item afterwards');
});

test('place: animated Scale on the original is left alone and explained', () => {
  const p = premiere();
  const clip = addClip(p, 0, { in: 0, out: 5, start: 0, end: 5, scale: 150, varying: true });
  const res = p.importResult({
    path: '/out/x.mov', place: true, sequenceId: 'seq-1', track: 0, startSec: 0, endSec: 5,
    inOffset: 0, outOffset: 5, sizeRatio: 0.5, matchSize: true, origNodeId: clip.nodeId
  });
  assert.strictEqual(res.placed, true);
  assert.strictEqual(res.scale, undefined);
  assert.match(res.note, /animated Scale/);
});

test('place: with no room above, the clip is imported and the user is told', () => {
  const p = premiere();
  const clip = addClip(p, 2, { in: 0, out: 5, start: 0, end: 5 });
  const res = p.importResult({
    path: '/out/x.mov', place: true, sequenceId: 'seq-1', track: 2, startSec: 0, endSec: 5,
    inOffset: 0, outOffset: 5, sizeRatio: 0.5, origNodeId: clip.nodeId
  });
  assert.deepStrictEqual([res.imported, res.placed], [true, false]);
  assert.match(res.note, /Add a video track/);
  const gone = p.importResult({ path: '/out/y.mov', place: true, sequenceId: 'closed', track: 0, startSec: 0, endSec: 5 });
  assert.deepStrictEqual([gone.imported, gone.placed], [true, false]);
});

test('errors come back as messages, never as a crash', () => {
  const p = premiere();
  p.app.project.importFiles = () => { throw new Error('disk offline'); };
  const res = p.importResult({ path: '/out/x.mov', place: false });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /disk offline/);
});

test('the script sticks to the old JavaScript that ExtendScript understands', () => {
  // ExtendScript is ES3: these would be syntax errors inside Premiere.
  const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/'(?:[^'\\]|\\.)*'/g, "''");
  assert.doesNotMatch(code, /=>|\b(let|const|class)\s|`|\.\.\.|\bJSON\.|\.forEach\(|\.map\(|\.filter\(|\.indexOf\(|\.trim\(|Object\.keys/);
  assert.doesNotMatch(code, /,\s*[}\]]/, 'no trailing commas');
});
