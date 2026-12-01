/*
 * Engine tests. Run with:  node --test premiere-upscaler/test
 * The tests that need ffmpeg skip themselves when it is not installed.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const engine = require('../extension/engine/engine.js');

const CAPS = { zscale: true, bwdif: true, yadif: true, full: true, missing: [], codecs: {} };
const TOOLS = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', version: { major: 6, minor: 1 }, caps: CAPS };

function fakeInfo(extra) {
  return Object.assign({
    file: path.join(os.tmpdir(), 'clip.mp4'), width: 1920, height: 1080, rotation: 0, sar: null,
    fps: 30000 / 1001, duration: 10, subsampling: '420', interlaced: false,
    color: { range: 'tv', space: 'bt709', transfer: 'bt709', primaries: 'bt709' },
    timecode: null, audio: [{ codec: 'aac' }]
  }, extra || {});
}

test('sizes: 1080p to 4K and 1440p are exact', () => {
  assert.deepStrictEqual(pick(engine.computeSize(1920, 1080, '4k')), [3840, 2160, true]);
  assert.deepStrictEqual(pick(engine.computeSize(1920, 1080, '1440p')), [2560, 1440, true]);
  assert.deepStrictEqual(pick(engine.computeSize(1920, 1080, '2x')), [3840, 2160, true]);
});

test('sizes: shape is kept, vertical video turns the box, sizes stay even', () => {
  assert.deepStrictEqual(pick(engine.computeSize(1080, 1920, '4k')), [2160, 3840, true]);
  assert.deepStrictEqual(pick(engine.computeSize(1920, 800, '4k')), [3840, 1600, true]);
  assert.deepStrictEqual(pick(engine.computeSize(1440, 1080, '4k')), [2880, 2160, true]);
  const odd = engine.computeSize(1280, 720, { w: 2001, h: 1125 });
  assert.strictEqual(odd.width % 2, 0);
  assert.strictEqual(odd.height % 2, 0);
});

test('sizes: a clip that is already large enough is not an upscale', () => {
  assert.strictEqual(engine.computeSize(3840, 2160, '4k').upscales, false);
  assert.strictEqual(engine.computeSize(4096, 2160, '1440p').upscales, false);
  assert.throws(() => engine.plan(TOOLS, fakeInfo({ width: 3840, height: 2160 }), { target: '4k' }), /already/);
});

function pick(s) { return [s.width, s.height, s.upscales]; }

test('graph: has the base resize, the right number of passes and the halo guard', () => {
  const g = engine.buildGraph({
    srcW: 1920, srcH: 1080, outW: 3840, outH: 2160, srcFmt: 'yuv420p16le', workFmt: 'yuv422p16le',
    outFmt: 'yuv422p10le', detail: engine.DETAIL.faithful, caps: CAPS, sar: null, pre: ''
  });
  assert.match(g, /zscale=w=3840:h=2160:filter=lanczos/);
  assert.strictEqual((g.match(/grainextract/g) || []).length, engine.DETAIL.faithful.iters);
  assert.strictEqual((g.match(/grainmerge/g) || []).length, engine.DETAIL.faithful.iters);
  assert.match(g, /erosion/);
  assert.match(g, /dilation/);
  assert.match(g, /maskedclamp/);
  assert.match(g, /\[vout\]$/);
  assert.doesNotMatch(g, /gblur/, 'the default preset assumes a sharp source');
});

test('graph: "off" does no consistency passes, soft presets model blur on luma only', () => {
  const base = {
    srcW: 1920, srcH: 1080, outW: 2560, outH: 1440, srcFmt: 'yuv420p16le', workFmt: 'yuv422p16le',
    outFmt: 'yuv422p10le', caps: CAPS, sar: null, pre: ''
  };
  const off = engine.buildGraph(Object.assign({ detail: engine.DETAIL.off }, base));
  assert.doesNotMatch(off, /grainextract/);
  assert.match(off, /maskedclamp/);
  const soft = engine.buildGraph(Object.assign({ detail: engine.DETAIL.verysoft }, base));
  assert.match(soft, /gblur=sigma=[\d.]+:steps=2:planes=1/);
});

test('graph: falls back to the built-in scaler, and to a plain resize on ancient ffmpeg', () => {
  const o = {
    srcW: 1920, srcH: 1080, outW: 3840, outH: 2160, srcFmt: 'yuv420p16le', workFmt: 'yuv422p16le',
    outFmt: 'yuv422p10le', detail: engine.DETAIL.faithful, sar: '4:3', pre: ''
  };
  const sws = engine.buildGraph(Object.assign({ caps: { zscale: false, full: true } }, o));
  assert.doesNotMatch(sws, /zscale/);
  assert.match(sws, /scale=w=3840:h=2160:flags=lanczos\+accurate_rnd\+full_chroma_int:param0=3/);
  assert.match(sws, /setsar=4\/3/);
  const old = engine.buildGraph(Object.assign({ caps: { zscale: false, full: false } }, o));
  assert.doesNotMatch(old, /maskedclamp|blend/);
});

test('plan: whole file keeps audio, timecode and colour labels', () => {
  const job = engine.plan(TOOLS, fakeInfo({ timecode: '01:00:00:00' }), { outPath: '/x/out.mov' });
  const a = job.args.join(' ');
  assert.match(a, /-map 0:a\? -c:a copy/);
  assert.match(a, /-timecode 01:00:00:00/);
  assert.match(a, /-colorspace bt709/);
  assert.match(a, /-color_range tv/);
  assert.match(a, /-c:v prores_ks -profile:v 3/);
  assert.match(a, /-fps_mode passthrough/);
  assert.ok(!job.args.includes('-ss'));
  assert.strictEqual(job.args[job.args.length - 1], '/x/out.mov');
});

test('plan: a range starts on a source frame and is seeked safely', () => {
  const fps = 30000 / 1001;
  const job = engine.plan(TOOLS, fakeInfo(), { start: 2.51, end: 4.0, outPath: '/x/out.mov', audio: false });
  const frame = job.start * fps;
  assert.ok(Math.abs(frame - Math.round(frame)) < 1e-6, 'start is on a frame boundary');
  assert.ok(job.start <= 2.51 && job.start > 2.51 - 1 / fps - 1e-9);
  assert.ok(job.start + job.duration >= 4.0 - 1e-9);
  const ss = parseFloat(job.args[job.args.indexOf('-ss') + 1]);
  assert.ok(ss < job.start && ss > job.start - 1 / fps);
  assert.ok(job.args.includes('-an'));
  assert.ok(!job.args.includes('-timecode'));
});

test('plan: older ffmpeg gets -vsync, interlaced sources get deinterlaced', () => {
  const old = Object.assign({}, TOOLS, { version: { major: 4, minor: 4 } });
  const job = engine.plan(old, fakeInfo({ interlaced: true }), { outPath: '/x/out.mov' });
  assert.ok(job.args.includes('-vsync'));
  assert.match(job.graph, /bwdif=mode=send_frame/);
  const keep = engine.plan(old, fakeInfo({ interlaced: true }), { outPath: '/x/out.mov', deinterlace: false });
  assert.doesNotMatch(keep.graph, /bwdif/);
});

test('plan: refuses a format this ffmpeg cannot write', () => {
  const tools = Object.assign({}, TOOLS, { caps: Object.assign({}, CAPS, { codecs: { hevc: false } }) });
  assert.throws(() => engine.plan(tools, fakeInfo(), { codec: 'hevc' }), /cannot write/);
});

test('probe parsing: rotation swaps the size, cover art is ignored', () => {
  const info = engine._parseProbeJson(JSON.stringify({
    streams: [
      { codec_type: 'video', width: 600, height: 600, disposition: { attached_pic: 1 } },
      { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080, pix_fmt: 'yuv420p10le',
        avg_frame_rate: '30/1', duration: '12.5', field_order: 'progressive',
        side_data_list: [{ rotation: -90 }], color_space: 'bt2020nc' },
      { codec_type: 'audio', codec_name: 'aac', channels: 2 }
    ],
    format: { duration: '12.5' }
  }), 'phone.mov');
  assert.strictEqual(info.width, 1080);
  assert.strictEqual(info.height, 1920);
  assert.strictEqual(info.fps, 30);
  assert.strictEqual(info.color.space, 'bt2020nc');
  assert.strictEqual(info.audio.length, 1);
  assert.throws(() => engine._parseProbeJson('{"streams":[{"codec_type":"audio"}]}', 'a.wav'), /no video/);
});

test('probe parsing: works from ffmpeg\'s own summary when ffprobe is missing', () => {
  const text = "Input #0, mov,mp4, from 'a.mp4':\n  Duration: 00:01:02.50, start: 0.000000, bitrate: 1 kb/s\n" +
    '  Stream #0:0(und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 800 kb/s, 29.97 fps, 29.97 tbr\n' +
    '  Stream #0:1(und): Audio: aac (LC), 48000 Hz, stereo\n';
  const info = engine._parseFfmpegBanner(text, 'a.mp4');
  assert.strictEqual(info.width, 1920);
  assert.strictEqual(info.height, 1080);
  assert.strictEqual(info.fps, 29.97);
  assert.strictEqual(info.duration, 62.5);
  assert.strictEqual(info.audio.length, 1);
});

/* ---------------- tests that run ffmpeg for real ---------------- */

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const live = { skip: hasFfmpeg ? false : 'ffmpeg is not installed' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'faithful-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function ff(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y'].concat(args), { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r;
}

function psnr(a, b) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', a, '-i', b, '-lavfi',
    '[0:v]format=yuv444p16le[a];[1:v]format=yuv444p16le[b];[a][b]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /PSNR y:([\d.]+|inf)/.exec(r.stderr);
  assert.ok(m, r.stderr);
  return m[1] === 'inf' ? Infinity : parseFloat(m[1]);
}

test('live: finds ffmpeg and reads a file', live, async () => {
  const tools = await engine.findFfmpeg();
  assert.ok(tools && tools.ffmpeg);
  assert.ok(tools.version.major >= 4);
  const src = path.join(tmp, 'src.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2', '-f', 'lavfi', '-i', 'sine=duration=2',
    '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
  const info = await engine.probe(tools, src);
  assert.strictEqual(info.width, 640);
  assert.strictEqual(info.height, 360);
  assert.strictEqual(info.fps, 25);
  assert.strictEqual(info.audio.length, 1);
});

test('live: upscales a whole clip, frame for frame, with audio', live, async () => {
  const tools = await engine.findFfmpeg();
  const src = path.join(tmp, 'src.mp4');
  const info = await engine.probe(tools, src);
  const job = engine.plan(tools, info, { target: '2x', outDir: tmp });
  const seen = [];
  const res = await engine.run(tools, job, (p) => seen.push(p.fraction)).promise;
  const out = await engine.probe(tools, res.outPath);
  assert.strictEqual(out.width, 1280);
  assert.strictEqual(out.height, 720);
  assert.strictEqual(out.codec, 'prores');
  assert.strictEqual(out.frames, 50);
  assert.strictEqual(out.audio.length, 1);
  assert.ok(seen.length > 0 && seen[seen.length - 1] > 0.9, 'progress was reported');
  // A second run must not overwrite the first.
  const again = engine.plan(tools, info, { target: '2x', outDir: tmp });
  assert.notStrictEqual(again.outPath, job.outPath);
});

test('live: a trimmed range begins on the requested source frame', live, async () => {
  const tools = await engine.findFfmpeg();
  // Each frame is a flat grey whose level is the frame number, so the first
  // frame of the output tells us exactly which source frame it came from.
  const src = path.join(tmp, 'count.mp4');
  ff(['-f', 'lavfi', '-i', 'color=c=black:size=320x180:rate=25:duration=4,format=gray,geq=lum=\'16+N*2\'',
    '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', '-g', '25', src]);
  const info = await engine.probe(tools, src);
  const job = engine.plan(tools, info, { target: '2x', start: 1.52, end: 2.48, outDir: tmp, audio: false });
  assert.ok(Math.abs(job.start - 1.52) < 1e-6);
  const res = await engine.run(tools, job).promise;
  const out = await engine.probe(tools, res.outPath);
  assert.strictEqual(out.frames, 24);
  // Compare the first and last output frames with source frames 38 and 61.
  const level = (file, which) => {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf',
      which + ',scale=1:1,format=yuv444p', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
    assert.ok(r.stdout.length >= 3, String(r.stderr));
    // three bytes per frame (Y, U, V); the luma byte carries the frame number
    return [r.stdout[0], r.stdout[r.stdout.length - 3], r.stdout.length / 3];
  };
  const got = level(res.outPath, 'null');
  assert.strictEqual(got[2], 24);
  assert.ok(Math.abs(got[0] - level(src, 'select=eq(n\\,38)')[0]) <= 1, 'first frame is source frame 38');
  assert.ok(Math.abs(got[1] - level(src, 'select=eq(n\\,61)')[0]) <= 1, 'last frame is source frame 61');
});

test('live: closer to the truth than a standard resize, and consistent with the source', live, async () => {
  const tools = await engine.findFfmpeg();
  // Ground truth at 1280x720, reduced to 640x360, enlarged back.
  const truth = path.join(tmp, 'truth.png');
  const small = path.join(tmp, 'small.png');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=1', '-frames:v', '1', '-vf', 'gblur=sigma=0.7', truth]);
  ff(['-i', truth, '-vf', 'scale=640:360:flags=bicubic', small]);
  const graph = (detail) => engine.buildGraph({
    srcW: 640, srcH: 360, outW: 1280, outH: 720, srcFmt: 'yuv444p16le', workFmt: 'yuv444p16le',
    outFmt: 'yuv444p16le', detail: engine.DETAIL[detail], caps: tools.caps, sar: null, pre: ''
  });
  const faithful = path.join(tmp, 'faithful.nut');
  const plain = path.join(tmp, 'plain.png');
  ff(['-i', small, '-filter_complex', graph('faithful'), '-map', '[vout]', '-c:v', 'ffv1', faithful]);
  ff(['-i', small, '-vf', 'scale=1280:720:flags=bicubic', plain]);
  const ours = psnr(faithful, truth), theirs = psnr(plain, truth);
  assert.ok(ours > theirs + 0.5, `faithful ${ours} dB should beat bicubic ${theirs} dB`);

  // Consistency: shrink the result and it should be the source again.
  const back = path.join(tmp, 'back.png');
  const backPlain = path.join(tmp, 'back_plain.png');
  ff(['-i', faithful, '-vf', 'scale=640:360:flags=bicubic', '-frames:v', '1', back]);
  ff(['-i', plain, '-vf', 'scale=640:360:flags=bicubic', backPlain]);
  const consistent = psnr(back, small), consistentPlain = psnr(backPlain, small);
  assert.ok(consistent > consistentPlain + 3, `shrunk result matches the source: ${consistent} dB vs ${consistentPlain} dB`);
});

test('live: no overshoot beyond the tolerance on a hard edge', live, async () => {
  const tools = await engine.findFfmpeg();
  // Black/white bars are the worst case for ringing and halos.
  const bars = path.join(tmp, 'bars.png');
  ff(['-f', 'lavfi', '-i', 'color=c=black:size=320x180:rate=1,format=gray,geq=lum=\'if(lt(mod(X,40),20),60,180)\'',
    '-frames:v', '1', bars]);
  const out = path.join(tmp, 'bars_up.gray');
  const g = engine.buildGraph({
    srcW: 320, srcH: 180, outW: 640, outH: 360, srcFmt: 'yuv444p16le', workFmt: 'yuv444p16le',
    outFmt: 'gray', detail: engine.DETAIL.verysoft, caps: tools.caps, sar: null, pre: ''
  });
  ff(['-i', bars, '-filter_complex', g, '-map', '[vout]', '-f', 'rawvideo', out]);
  const px = fs.readFileSync(out);
  let lo = 255, hi = 0;
  for (let i = 0; i < px.length; i++) { if (px[i] < lo) lo = px[i]; if (px[i] > hi) hi = px[i]; }
  const allowed = Math.ceil((180 - 60) * engine.DETAIL.verysoft.tol) + 3; // + rounding and range conversion
  assert.ok(hi <= 180 + allowed, `brightest pixel ${hi}`);
  assert.ok(lo >= 60 - allowed, `darkest pixel ${lo}`);
});

test('live: preview renders matching before and after stills', live, async () => {
  const tools = await engine.findFfmpeg();
  const src = path.join(tmp, 'src.mp4');
  const info = await engine.probe(tools, src);
  const p = await engine.preview(tools, info, { target: '4k', time: 1, viewW: 320, viewH: 180, outDir: tmp, cx: 0.9, cy: 0.1 });
  const a = await engine.probe(tools, p.before), b = await engine.probe(tools, p.after);
  assert.strictEqual(a.width, b.width);
  assert.strictEqual(a.height, b.height);
  assert.strictEqual(a.width, p.width);
  assert.ok(p.width >= 320 && p.width <= 340, 'width ' + p.width);
  assert.ok(p.region.x + p.region.w <= info.width && p.region.y >= 0);
  const thumb = await engine.thumbnail(tools, info, { time: 1, outDir: tmp, width: 160 });
  assert.strictEqual((await engine.probe(tools, thumb)).width, 160);
});

test('live: cancelling stops the job and removes the partial file', live, async () => {
  const tools = await engine.findFfmpeg();
  const src = path.join(tmp, 'long.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=20', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', src]);
  const info = await engine.probe(tools, src);
  const job = engine.plan(tools, info, { target: '4k', outDir: tmp });
  const task = engine.run(tools, job);
  setTimeout(() => task.cancel(), 800);
  await assert.rejects(task.promise, (e) => e.cancelled === true);
  assert.strictEqual(fs.existsSync(job.outPath), false);
});
