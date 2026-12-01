/*
 * Faithful Upscale - engine
 *
 * Builds and runs an ffmpeg filter graph that enlarges video without inventing
 * detail. No neural network, no generative model: every output pixel is a
 * weighted combination of nearby source pixels.
 *
 *   1. Lanczos-3 resampling at 16-bit precision (the base enlargement).
 *   2. Consistency passes (iterative back-projection): the enlarged frame is
 *      reduced back to the source size and compared with the real source; the
 *      difference is fed back. After this the output, shrunk again, matches
 *      the source, so it cannot contain structure the source does not imply.
 *   3. Halo guard: each output pixel is limited to the range of the source
 *      pixels around it (plus a small tolerance), which removes the ringing
 *      and bright/dark outlines that sharpening usually leaves on edges.
 *
 * This file runs under Node.js: inside the Premiere panel (CEP exposes Node)
 * and from the command line (cli.js). It is written in conservative
 * JavaScript because older Premiere versions embed an old Node.
 */
'use strict';

var childProcess = require('child_process');
var fs = require('fs');
var os = require('os');
var path = require('path');

var IS_WIN = process.platform === 'win32';

/* ------------------------------------------------------------------ */
/* Options the user can choose                                         */
/* ------------------------------------------------------------------ */

// Detail recovery presets. `sigma` is the assumed softness of the source,
// measured in source pixels; 0 assumes a sharp source and is safe for
// anything. `iters` is the number of consistency passes, `tol` the halo
// guard tolerance as a fraction of local contrast.
var DETAIL = {
  off:      { label: 'Off (clean resize only)',  sigma: 0,   iters: 0, tol: 0.10 },
  faithful: { label: 'Faithful (recommended)',   sigma: 0,   iters: 2, tol: 0.10 },
  soft:     { label: 'Soft footage',             sigma: 0.2, iters: 3, tol: 0.10 },
  verysoft: { label: 'Very soft footage',        sigma: 0.4, iters: 3, tol: 0.20 }
};

// Target sizes. The source is scaled to fit inside the box without changing
// its shape; the box is turned on its side for vertical video.
var TARGETS = {
  '1440p': { label: '2K / 1440p (2560 x 1440)', w: 2560, h: 1440 },
  '4k':    { label: '4K UHD (3840 x 2160)',     w: 3840, h: 2160 },
  '2x':    { label: 'Exactly 2x',               factor: 2 }
};

var CODECS = {
  prores_hq: {
    label: 'ProRes 422 HQ (best for editing)', ext: '.mov', encoder: 'prores_ks',
    pixfmt: 'yuv422p10le', work: 'yuv422p16le',
    args: ['-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0']
  },
  prores: {
    label: 'ProRes 422 (smaller)', ext: '.mov', encoder: 'prores_ks',
    pixfmt: 'yuv422p10le', work: 'yuv422p16le',
    args: ['-c:v', 'prores_ks', '-profile:v', '2', '-vendor', 'apl0']
  },
  prores_4444: {
    label: 'ProRes 4444 (full colour detail)', ext: '.mov', encoder: 'prores_ks',
    pixfmt: 'yuv444p10le', work: 'yuv444p16le',
    args: ['-c:v', 'prores_ks', '-profile:v', '4', '-vendor', 'apl0']
  },
  dnxhr_hqx: {
    label: 'DNxHR HQX 10-bit', ext: '.mov', encoder: 'dnxhd',
    pixfmt: 'yuv422p10le', work: 'yuv422p16le',
    args: ['-c:v', 'dnxhd', '-profile:v', 'dnxhr_hqx']
  },
  hevc: {
    label: 'H.265 10-bit (small file)', ext: '.mp4', encoder: 'libx265',
    pixfmt: 'yuv420p10le', work: 'yuv420p16le',
    args: ['-c:v', 'libx265', '-crf', '14', '-preset', 'medium', '-tag:v', 'hvc1']
  },
  h264: {
    label: 'H.264 8-bit (small file)', ext: '.mp4', encoder: 'libx264',
    pixfmt: 'yuv420p', work: 'yuv420p16le',
    args: ['-c:v', 'libx264', '-crf', '14', '-preset', 'slow']
  }
};

// Filters the full pipeline needs. All have shipped with ffmpeg since 4.0.
var REQUIRED_FILTERS = ['blend', 'erosion', 'dilation', 'maskedclamp', 'mix', 'gblur', 'split'];

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function exec(file, args, opts) {
  return new Promise(function (resolve) {
    var o = opts || {};
    var child;
    try {
      child = childProcess.spawn(file, args, { windowsHide: true });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e && e.message || e), error: e });
      return;
    }
    var out = [], err = [], done = false;
    var timer = o.timeout ? setTimeout(function () { try { child.kill(); } catch (e) {} }, o.timeout) : null;
    function finish(res) {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    }
    child.stdout.on('data', function (d) { out.push(d); });
    child.stderr.on('data', function (d) { err.push(d); });
    child.on('error', function (e) {
      finish({ code: -1, stdout: '', stderr: String(e && e.message || e), error: e });
    });
    child.on('close', function (code) {
      finish({ code: code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

function exists(p) {
  try { return fs.statSync(p).isFile(); } catch (e) { return false; }
}

function even(n) { return Math.max(2, Math.round(n / 2) * 2); }

function num(v, dflt) {
  var n = parseFloat(v);
  return isFinite(n) ? n : dflt;
}

function ratio(str, dflt) {
  if (!str || typeof str !== 'string') return dflt;
  var m = str.split(/[\/:]/);
  var a = parseFloat(m[0]), b = m.length > 1 ? parseFloat(m[1]) : 1;
  if (!isFinite(a) || !isFinite(b) || b === 0) return dflt;
  return a / b;
}

function fmtNum(n) {
  // Short, locale-independent decimal for filter arguments.
  return String(Math.round(n * 10000) / 10000);
}

/* ------------------------------------------------------------------ */
/* Locating ffmpeg                                                     */
/* ------------------------------------------------------------------ */

function candidateFfmpegPaths(override) {
  var exe = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg';
  var list = [];
  if (override) {
    list.push(override);
    list.push(path.join(override, exe));
    list.push(path.join(override, 'bin', exe));
  }
  // A copy dropped inside the plugin folder wins over anything system-wide.
  list.push(path.join(__dirname, '..', 'bin', exe));
  var home = os.homedir();
  if (IS_WIN) {
    var env = process.env;
    if (env.LOCALAPPDATA) list.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exe));
    if (env.ProgramFiles) list.push(path.join(env.ProgramFiles, 'ffmpeg', 'bin', exe));
    if (env.ChocolateyInstall) list.push(path.join(env.ChocolateyInstall, 'bin', exe));
    list.push('C:\\ffmpeg\\bin\\' + exe);
    list.push('C:\\ProgramData\\chocolatey\\bin\\' + exe);
    list.push(path.join(home, 'scoop', 'shims', exe));
    list.push(path.join(home, 'ffmpeg', 'bin', exe));
  } else {
    // Apps launched from the Dock do not see the shell's PATH, so the usual
    // Homebrew and MacPorts locations are checked explicitly.
    list.push('/opt/homebrew/bin/ffmpeg');
    list.push('/usr/local/bin/ffmpeg');
    list.push('/opt/local/bin/ffmpeg');
    list.push('/usr/bin/ffmpeg');
    list.push(path.join(home, 'bin', 'ffmpeg'));
    list.push(path.join(home, 'Applications', 'ffmpeg'));
    list.push('/Applications/ffmpeg');
  }
  list.push(exe); // whatever PATH resolves
  return list;
}

function parseVersion(text) {
  var m = /ffmpeg version\s+(\S+)/.exec(text || '');
  if (!m) return { text: '', major: 0, minor: 0 };
  var n = /(\d+)\.(\d+)/.exec(m[1]);
  return { text: m[1], major: n ? parseInt(n[1], 10) : 0, minor: n ? parseInt(n[2], 10) : 0 };
}

function parseList(text) {
  // `ffmpeg -filters` / `-encoders` print " FLAGS name  description".
  var names = {};
  (text || '').split(/\r?\n/).forEach(function (line) {
    var m = /^\s*[A-Z.|]{2,7}\s+([A-Za-z0-9_]+)\s/.exec(line);
    if (m) names[m[1]] = true;
  });
  return names;
}

/**
 * Finds a working ffmpeg and reports what it can do.
 * Resolves to null when none is found.
 */
function findFfmpeg(override) {
  var list = candidateFfmpegPaths(override);
  var index = 0;
  function next() {
    if (index >= list.length) return Promise.resolve(null);
    var candidate = list[index++];
    var isBare = candidate.indexOf(path.sep) < 0 && candidate.indexOf('/') < 0;
    if (!isBare && !exists(candidate)) return next();
    return exec(candidate, ['-hide_banner', '-version'], { timeout: 15000 }).then(function (r) {
      if (r.code !== 0 || !/ffmpeg version/.test(r.stdout)) return next();
      return describeFfmpeg(candidate, r.stdout);
    });
  }
  return next();
}

function describeFfmpeg(ffmpegPath, versionText) {
  var probeName = IS_WIN ? 'ffprobe.exe' : 'ffprobe';
  var dir = path.dirname(ffmpegPath);
  var isBare = ffmpegPath.indexOf(path.sep) < 0 && ffmpegPath.indexOf('/') < 0;
  var probePath = isBare ? probeName : path.join(dir, probeName);
  return Promise.all([
    exec(ffmpegPath, ['-hide_banner', '-filters'], { timeout: 15000 }),
    exec(ffmpegPath, ['-hide_banner', '-encoders'], { timeout: 15000 }),
    exec(probePath, ['-hide_banner', '-version'], { timeout: 15000 })
  ]).then(function (res) {
    var filters = parseList(res[0].stdout);
    var encoders = parseList(res[1].stdout);
    var missing = REQUIRED_FILTERS.filter(function (f) { return !filters[f]; });
    var codecs = {};
    Object.keys(CODECS).forEach(function (k) { codecs[k] = !!encoders[CODECS[k].encoder]; });
    return {
      ffmpeg: ffmpegPath,
      ffprobe: res[2].code === 0 ? probePath : null,
      version: parseVersion(versionText),
      caps: {
        zscale: !!filters.zscale,
        bwdif: !!filters.bwdif,
        yadif: !!filters.yadif,
        full: missing.length === 0,
        missing: missing,
        codecs: codecs
      }
    };
  });
}

/* ------------------------------------------------------------------ */
/* Reading the source file                                             */
/* ------------------------------------------------------------------ */

function subsamplingOf(pixfmt) {
  var p = String(pixfmt || '');
  if (/gbr|rgb|bgr|argb|abgr|pal8/.test(p)) return 'rgb';
  if (/gray|mono/.test(p)) return 'gray';
  if (/444/.test(p)) return '444';
  if (/422|yuyv|uyvy|yvyu/.test(p)) return '422';
  if (/440/.test(p)) return '444';
  if (/411|410/.test(p)) return '420';
  return '420';
}

function workFormatFor(sub) {
  if (sub === '444' || sub === 'rgb' || sub === 'gray') return 'yuv444p16le';
  if (sub === '422') return 'yuv422p16le';
  return 'yuv420p16le';
}

function parseProbeJson(text, file) {
  var data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('Could not read this file\'s details.'); }
  var streams = data.streams || [];
  var v = null, i;
  for (i = 0; i < streams.length; i++) {
    var s = streams[i];
    if (s.codec_type !== 'video') continue;
    if (s.disposition && s.disposition.attached_pic) continue; // cover art
    v = s;
    break;
  }
  if (!v) throw new Error('This file has no video in it.');
  var fmt = data.format || {};

  var rotation = 0;
  if (v.tags && v.tags.rotate) rotation = num(v.tags.rotate, 0);
  (v.side_data_list || []).forEach(function (sd) {
    if (sd && sd.rotation !== undefined) rotation = num(sd.rotation, rotation);
  });
  rotation = ((Math.round(rotation) % 360) + 360) % 360;
  var turned = rotation === 90 || rotation === 270;

  var w = parseInt(v.width, 10), h = parseInt(v.height, 10);
  var fps = ratio(v.avg_frame_rate, 0) || ratio(v.r_frame_rate, 0) || 0;
  var duration = num(v.duration, NaN);
  if (!isFinite(duration)) duration = num(fmt.duration, NaN);
  if (!isFinite(duration) && v.tags && v.tags.DURATION) {
    var t = /(\d+):(\d+):([\d.]+)/.exec(v.tags.DURATION);
    if (t) duration = parseInt(t[1], 10) * 3600 + parseInt(t[2], 10) * 60 + parseFloat(t[3]);
  }
  var field = String(v.field_order || 'progressive');
  var timecode = (v.tags && v.tags.timecode) || (fmt.tags && fmt.tags.timecode) || null;
  if (!timecode) {
    streams.forEach(function (s) {
      if (!timecode && s.tags && s.tags.timecode) timecode = s.tags.timecode;
    });
  }
  var audio = streams.filter(function (s) { return s.codec_type === 'audio'; })
    .map(function (s) { return { codec: s.codec_name, channels: s.channels, rate: s.sample_rate }; });

  function known(x) { return x && x !== 'unknown' && x !== 'unspecified' && x !== 'reserved' ? x : null; }

  return {
    file: file,
    width: turned ? h : w,
    height: turned ? w : h,
    rotation: rotation,
    sar: v.sample_aspect_ratio && v.sample_aspect_ratio !== '0:1' && v.sample_aspect_ratio !== '1:1'
      ? v.sample_aspect_ratio : null,
    fps: fps,
    fpsText: v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : (v.r_frame_rate || ''),
    duration: isFinite(duration) ? duration : 0,
    frames: parseInt(v.nb_frames, 10) || 0,
    codec: v.codec_name || '',
    pixfmt: v.pix_fmt || '',
    subsampling: subsamplingOf(v.pix_fmt),
    bits: parseInt(v.bits_per_raw_sample, 10) || (/p1[0246]|10le|12le|16le/.test(v.pix_fmt || '') ? 10 : 8),
    interlaced: /^(tt|bb|tb|bt)$/.test(field),
    fieldOrder: field,
    color: {
      range: known(v.color_range),
      space: known(v.color_space),
      transfer: known(v.color_transfer),
      primaries: known(v.color_primaries)
    },
    timecode: timecode,
    audio: audio
  };
}

// Fallback for ffmpeg installs that come without ffprobe: read the summary
// ffmpeg prints about its input.
function parseFfmpegBanner(text, file) {
  var m = /Stream #\d+:\d+[^\n]*: Video: ([^\n]*)/.exec(text || '');
  if (!m) throw new Error('This file has no video in it.');
  var line = m[1];
  var size = /,\s*(\d{2,5})x(\d{2,5})/.exec(line);
  if (!size) throw new Error('Could not read the size of this video.');
  var fps = /([\d.]+)\s*fps/.exec(line);
  var pix = /^[^,]+,\s*([a-z0-9]+)/.exec(line);
  var dur = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(text);
  var sar = /SAR\s+(\d+:\d+)/.exec(line);
  var pixfmt = pix ? pix[1] : 'yuv420p';
  return {
    file: file,
    width: parseInt(size[1], 10),
    height: parseInt(size[2], 10),
    rotation: 0,
    sar: sar && sar[1] !== '1:1' ? sar[1] : null,
    fps: fps ? parseFloat(fps[1]) : 0,
    fpsText: fps ? fps[1] : '',
    duration: dur ? parseInt(dur[1], 10) * 3600 + parseInt(dur[2], 10) * 60 + parseFloat(dur[3]) : 0,
    frames: 0,
    codec: (/^([a-z0-9_]+)/.exec(line) || [])[1] || '',
    pixfmt: pixfmt,
    subsampling: subsamplingOf(pixfmt),
    bits: /10le|12le|16le/.test(pixfmt) ? 10 : 8,
    interlaced: /interlaced|top first|bottom first/.test(line),
    fieldOrder: /interlaced|top first|bottom first/.test(line) ? 'tt' : 'progressive',
    color: { range: null, space: null, transfer: null, primaries: null },
    timecode: null,
    audio: /Stream #\d+:\d+[^\n]*: Audio:/.test(text) ? [{ codec: 'unknown' }] : []
  };
}

function probe(tools, file) {
  if (!exists(file)) return Promise.reject(new Error('File not found: ' + file));
  if (tools.ffprobe) {
    return exec(tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { timeout: 60000 }).then(function (r) {
      if (r.code !== 0) throw new Error('This file could not be read. ' + lastLine(r.stderr));
      return parseProbeJson(r.stdout, file);
    });
  }
  return exec(tools.ffmpeg, ['-hide_banner', '-i', file], { timeout: 60000 }).then(function (r) {
    return parseFfmpegBanner(r.stderr, file);
  });
}

function lastLine(text) {
  var lines = String(text || '').split(/\r?\n/).filter(function (l) { return l.trim(); });
  return lines.length ? lines[lines.length - 1].trim() : '';
}

/* ------------------------------------------------------------------ */
/* Sizing                                                              */
/* ------------------------------------------------------------------ */

/**
 * Works out the output size for a source and a target choice.
 * `target` is a key of TARGETS or { w, h } / { factor } for a custom size.
 */
function computeSize(srcW, srcH, target) {
  var t = typeof target === 'string' ? TARGETS[target] : target;
  if (!t) throw new Error('Unknown target size: ' + target);
  var factor;
  if (t.factor) {
    factor = t.factor;
  } else {
    var boxW = t.w, boxH = t.h;
    // Turn the box for vertical video so 1080x1920 becomes 2160x3840.
    if ((srcH > srcW) !== (boxH > boxW)) { var tmp = boxW; boxW = boxH; boxH = tmp; }
    factor = Math.min(boxW / srcW, boxH / srcH);
  }
  var outW = even(srcW * factor), outH = even(srcH * factor);
  return {
    width: outW,
    height: outH,
    factor: factor,
    upscales: outW > srcW || outH > srcH
  };
}

/* ------------------------------------------------------------------ */
/* The filter graph                                                    */
/* ------------------------------------------------------------------ */

function resizer(caps) {
  // Returns a function producing "resize to w x h with kernel k, then pin the
  // pixel format" so the resize also handles any change of chroma layout in
  // a single resampling step.
  if (caps.zscale) {
    return function (w, h, kernel, fmt) {
      var f = kernel === 'lanczos' ? 'lanczos:param_a=3'
        : kernel === 'bicubic' ? 'bicubic:param_a=0:param_b=0.5'
        : 'bilinear';
      return 'zscale=w=' + w + ':h=' + h + ':filter=' + f + ',format=' + fmt;
    };
  }
  return function (w, h, kernel, fmt) {
    var f = kernel === 'lanczos' ? 'lanczos+accurate_rnd+full_chroma_int:param0=3'
      : kernel === 'bicubic' ? 'bicubic+accurate_rnd+full_chroma_int:param0=0:param1=0.5'
      : 'bilinear+accurate_rnd+full_chroma_int';
    return 'scale=w=' + w + ':h=' + h + ':flags=' + f + ',format=' + fmt;
  };
}

/**
 * Builds the filter_complex string.
 *
 *   o.srcW/srcH   size of the frames entering the graph (after `pre`)
 *   o.outW/outH   size wanted
 *   o.srcFmt      16-bit working format with the source's chroma layout
 *   o.workFmt     16-bit working format with the output's chroma layout
 *   o.outFmt      final pixel format handed to the encoder
 *   o.detail      a DETAIL entry
 *   o.caps        capabilities from findFfmpeg()
 *   o.pre         filters applied first (crop, deinterlace), may be ''
 *   o.sar         sample aspect ratio to keep ("N:D"), or null
 *   o.input       input label, default "0:v:0"
 */
function buildGraph(o) {
  var rs = resizer(o.caps);
  var d = o.detail;
  var full = o.caps.full !== false;
  var iters = full ? d.iters : 0;
  var factor = o.outW / o.srcW;
  var parts = [];
  var head = '[' + (o.input || '0:v:0') + ']' + (o.pre ? o.pre + ',' : '') + 'format=' + o.srcFmt;
  var finish = (o.caps.zscale ? 'zscale=dither=error_diffusion,' : '') + 'format=' + o.outFmt +
    (o.sar ? ',setsar=' + o.sar.replace(':', '/') : ',setsar=1');

  if (!full) {
    // Very old ffmpeg: clean resize only.
    parts.push(head + ',' + rs(o.outW, o.outH, 'lanczos', o.workFmt) + ',' + finish + '[vout]');
    return parts.join(';');
  }

  var copies = iters + 2; // base, one per pass, one for the halo guard
  var labels = [];
  for (var i = 0; i < copies; i++) labels.push('[s' + i + ']');
  parts.push(head + ',split=' + copies + labels.join(''));

  // 1. Base enlargement.
  parts.push('[s0]' + rs(o.outW, o.outH, 'lanczos', o.workFmt) + '[c0]');

  // 2. Consistency passes. The camera/encoder that made the source is
  //    modelled as an optional slight blur followed by a bicubic reduction.
  var sigma = d.sigma * factor; // preset sigma is in source pixels
  for (var k = 0; k < iters; k++) {
    var blur = sigma > 0.01 ? 'gblur=sigma=' + fmtNum(sigma) + ':steps=2:planes=1,' : '';
    parts.push('[c' + k + ']split[c' + k + 'a][c' + k + 'b]');
    parts.push('[c' + k + 'a]' + blur + rs(o.srcW, o.srcH, 'bicubic', o.srcFmt) + '[d' + k + ']');
    parts.push('[s' + (k + 1) + '][d' + k + ']blend=all_mode=grainextract[r' + k + ']');
    parts.push('[r' + k + ']' + rs(o.outW, o.outH, 'bicubic', o.workFmt) + '[u' + k + ']');
    parts.push('[c' + k + 'b][u' + k + ']blend=all_mode=grainmerge[c' + (k + 1) + ']');
  }

  // 3. Halo guard: local minimum and maximum of the source, enlarged
  //    smoothly, widened by the tolerance.
  var last = '[s' + (copies - 1) + ']';
  parts.push(last + 'split[e0][e1]');
  parts.push('[e0]erosion,' + rs(o.outW, o.outH, 'bilinear', o.workFmt) + '[lo0]');
  parts.push('[e1]dilation,' + rs(o.outW, o.outH, 'bilinear', o.workFmt) + '[hi0]');
  if (d.tol > 0) {
    var a = fmtNum(1 + d.tol), b = fmtNum(-d.tol);
    parts.push('[lo0]split[la][lb]');
    parts.push('[hi0]split[ha][hb]');
    parts.push('[la][ha]mix=inputs=2:weights=\'' + a + ' ' + b + '\'[lo]');
    parts.push('[hb][lb]mix=inputs=2:weights=\'' + a + ' ' + b + '\'[hi]');
  } else {
    parts.push('[lo0]null[lo]');
    parts.push('[hi0]null[hi]');
  }
  parts.push('[c' + iters + '][lo][hi]maskedclamp,' + finish + '[vout]');
  return parts.join(';');
}

/* ------------------------------------------------------------------ */
/* Planning a job                                                      */
/* ------------------------------------------------------------------ */

function colorArgs(info, outH) {
  var c = info.color || {};
  var args = [];
  // Unlabelled HD is BT.709 by convention; label the result so every app
  // reads it the same way. Pixel values themselves are never converted.
  var space = c.space || (info.height >= 720 ? 'bt709' : null);
  if (info.subsampling === 'rgb') space = 'bt709';
  if (space) args.push('-colorspace', space);
  if (c.primaries || space === 'bt709') args.push('-color_primaries', c.primaries || 'bt709');
  if (c.transfer || space === 'bt709') args.push('-color_trc', c.transfer || 'bt709');
  if (c.range && info.subsampling !== 'rgb') args.push('-color_range', c.range);
  return args;
}

function preFilters(info, opts, caps) {
  var pre = [];
  if (info.subsampling === 'rgb') {
    // RGB sources are moved to YUV once, with the HD matrix.
    pre.push('scale=out_color_matrix=bt709:out_range=tv');
  }
  if (info.interlaced && opts.deinterlace !== false) {
    if (caps.bwdif) pre.push('bwdif=mode=send_frame:parity=auto:deint=all');
    else if (caps.yadif) pre.push('yadif=mode=send_frame:parity=auto:deint=all');
  }
  return pre;
}

function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  var ext = path.extname(p), base = p.slice(0, p.length - ext.length);
  for (var i = 2; i < 1000; i++) {
    var candidate = base + '_' + i + ext;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return base + '_' + Date.now() + ext;
}

function tcLabel(seconds) {
  var s = Math.max(0, Math.floor(seconds));
  function two(n) { return n < 10 ? '0' + n : String(n); }
  return two(Math.floor(s / 3600)) + two(Math.floor(s / 60) % 60) + two(s % 60);
}

/**
 * Turns a probed source and the user's choices into a complete ffmpeg call.
 *
 * opts: {
 *   target      key of TARGETS, or {w,h} / {factor}
 *   detail      key of DETAIL
 *   codec       key of CODECS
 *   outDir      folder for the result (default: beside the source)
 *   outPath     exact output path (overrides outDir)
 *   start, end  optional range of the source in seconds
 *   audio       false to leave audio out
 *   deinterlace false to keep interlaced fields as they are
 * }
 */
function plan(tools, info, opts) {
  opts = opts || {};
  var caps = tools.caps;
  var detail = DETAIL[opts.detail || 'faithful'];
  if (!detail) throw new Error('Unknown detail setting: ' + opts.detail);
  var codecKey = opts.codec || 'prores_hq';
  var codec = CODECS[codecKey];
  if (!codec) throw new Error('Unknown format: ' + codecKey);
  if (caps.codecs && caps.codecs[codecKey] === false) {
    throw new Error('This copy of ffmpeg cannot write ' + codec.label + '. Choose another format.');
  }
  var size = computeSize(info.width, info.height, opts.target || '4k');
  if (!size.upscales) {
    throw new Error('This clip is already ' + info.width + ' x ' + info.height +
      ', which is as large as the size you chose.');
  }

  var hasRange = isFinite(opts.start) && isFinite(opts.end) && opts.end > opts.start;
  var start = 0, length = info.duration;
  if (hasRange) {
    // Snap the start to a source frame so the result lines up frame for frame.
    var fps = info.fps || 0;
    start = Math.max(0, opts.start);
    if (fps > 0) start = Math.floor(start * fps + 1e-6) / fps;
    var end = info.duration > 0 ? Math.min(opts.end, info.duration) : opts.end;
    if (fps > 0) end = Math.ceil(end * fps - 1e-6) / fps;
    length = Math.max(end - start, fps > 0 ? 1 / fps : 0.04);
  }

  var srcFmt = workFormatFor(info.subsampling);
  var graph = buildGraph({
    srcW: info.width, srcH: info.height, outW: size.width, outH: size.height,
    srcFmt: srcFmt, workFmt: codec.work, outFmt: codec.pixfmt,
    detail: detail, caps: caps, sar: info.sar,
    pre: preFilters(info, opts, caps).join(',')
  });

  var outPath = opts.outPath;
  if (!outPath) {
    var dir = opts.outDir || path.dirname(info.file);
    var base = path.basename(info.file, path.extname(info.file));
    var tag = '_upscaled_' + size.height + 'p';
    if (hasRange) tag += '_' + tcLabel(start) + '-' + tcLabel(start + length);
    outPath = uniquePath(path.join(dir, base + tag + codec.ext));
  }

  var args = ['-hide_banner', '-nostdin', '-y'];
  var seek = 0;
  if (hasRange) {
    // Seeking half a frame early guarantees the snapped frame is included.
    seek = info.fps > 0 ? Math.max(0, start - 0.5 / info.fps) : start;
    if (seek > 0) args.push('-ss', fmtTime(seek));
  }
  args.push('-i', info.file);
  if (hasRange) {
    // ffmpeg keeps a frame only if it ends before the limit, and timestamps
    // count from the seek point, so the limit sits half a frame past the end
    // of the last wanted frame.
    var limit = length + (start - seek) + (info.fps > 0 ? 0.5 / info.fps : 0);
    args.push('-t', fmtTime(limit));
  }
  args.push('-filter_complex', graph, '-map', '[vout]');

  var wantAudio = opts.audio !== false && info.audio && info.audio.length > 0;
  if (wantAudio) {
    args.push('-map', '0:a?');
    var mov = codec.ext === '.mov';
    var copyable = !hasRange && info.audio.every(function (a) {
      return mov ? /^(aac|alac|ac3|mp3|pcm_s16le|pcm_s24le|pcm_s16be|pcm_s24be|pcm_s32le|pcm_f32le)$/.test(a.codec)
        : /^(aac|ac3|mp3|alac)$/.test(a.codec);
    });
    if (copyable) args.push('-c:a', 'copy');
    else if (mov) args.push('-c:a', 'pcm_s24le');
    else args.push('-c:a', 'aac', '-b:a', '320k');
  } else {
    args.push('-an');
  }

  args = args.concat(codec.args);
  args = args.concat(colorArgs(info, size.height));
  // Keep every frame exactly once with its original timing.
  var v = tools.version || { major: 0, minor: 0 };
  if (v.major > 5 || (v.major === 5 && v.minor >= 1)) args.push('-fps_mode', 'passthrough');
  else args.push('-vsync', '0');
  args.push('-map_metadata', '0');
  if (info.timecode && !hasRange) args.push('-timecode', info.timecode);
  if (codec.ext === '.mp4') args.push('-movflags', '+faststart');
  args.push('-progress', 'pipe:1', '-nostats', outPath);

  return {
    args: args,
    graph: graph,
    outPath: outPath,
    width: size.width,
    height: size.height,
    factor: size.factor,
    start: start,
    duration: length,
    hasRange: hasRange,
    hasAudio: !!wantAudio,
    detail: opts.detail || 'faithful',
    codec: codecKey,
    limited: caps.full === false
  };
}

function fmtTime(sec) {
  return (Math.round(sec * 1000000) / 1000000).toFixed(6);
}

/* ------------------------------------------------------------------ */
/* Running                                                             */
/* ------------------------------------------------------------------ */

/**
 * Runs a planned job. Returns { promise, cancel }.
 * onProgress receives { fraction, fps, seconds }.
 */
function run(tools, job, onProgress) {
  var child = childProcess.spawn(tools.ffmpeg, job.args, { windowsHide: true });
  var cancelled = false, errTail = '', buffer = '', settled = false;
  var started = Date.now();
  var state = { frame: 0, fps: 0 };

  var promise = new Promise(function (resolve, reject) {
    function settle(fn, value) {
      if (settled) return;
      settled = true;
      fn(value);
    }
    child.stdout.on('data', function (chunk) {
      buffer += chunk.toString('utf8');
      var lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      lines.forEach(function (line) {
        var eq = line.indexOf('=');
        if (eq < 0) return;
        var key = line.slice(0, eq).trim(), value = line.slice(eq + 1).trim();
        if (key === 'frame') state.frame = parseInt(value, 10) || state.frame;
        else if (key === 'fps') state.fps = parseFloat(value) || state.fps;
        else if (key === 'out_time_us' || key === 'out_time_ms') {
          // Both keys are in microseconds (a long-standing ffmpeg quirk).
          var t = parseInt(value, 10);
          if (isFinite(t) && t >= 0 && onProgress) {
            var seconds = t / 1000000;
            var fraction = job.duration > 0 ? Math.min(1, seconds / job.duration) : 0;
            onProgress({ fraction: fraction, fps: state.fps, seconds: seconds,
              elapsed: (Date.now() - started) / 1000 });
          }
        }
      });
    });
    child.stderr.on('data', function (chunk) {
      errTail = (errTail + chunk.toString('utf8')).slice(-4000);
    });
    child.on('error', function (e) { settle(reject, new Error('Could not start ffmpeg: ' + e.message)); });
    child.on('close', function (code) {
      if (cancelled) {
        removeQuietly(job.outPath);
        var c = new Error('Cancelled');
        c.cancelled = true;
        settle(reject, c);
      } else if (code !== 0) {
        removeQuietly(job.outPath);
        settle(reject, new Error(explain(errTail)));
      } else {
        settle(resolve, { outPath: job.outPath, seconds: (Date.now() - started) / 1000 });
      }
    });
  });

  return {
    promise: promise,
    cancel: function () {
      cancelled = true;
      try { child.kill(); } catch (e) {}
    }
  };
}

function removeQuietly(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
}

function explain(stderr) {
  var text = String(stderr || '');
  if (/No space left on device/i.test(text)) return 'The disk is full.';
  if (/Permission denied/i.test(text)) return 'No permission to write in the output folder. Choose a different folder.';
  if (/No such file or directory/i.test(text)) return 'A file or folder could not be found. ' + lastLine(text);
  if (/Cannot allocate memory|out of memory/i.test(text)) return 'Not enough memory for this size.';
  var line = lastLine(text);
  return line ? 'ffmpeg stopped: ' + line : 'ffmpeg stopped unexpectedly.';
}

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

/**
 * Renders one frame two ways for a before/after comparison:
 *   before - plain bicubic enlargement (what a timeline scale gives you)
 *   after  - this engine with the chosen settings
 * Only a region of the frame is processed so it returns quickly.
 *
 * opts: { target, detail, time, cx, cy, viewW, viewH, outDir }
 * cx/cy are the centre of the region as fractions of the frame.
 */
function preview(tools, info, opts) {
  opts = opts || {};
  var detail = DETAIL[opts.detail || 'faithful'];
  var size = computeSize(info.width, info.height, opts.target || '4k');
  var f = size.factor;
  var viewW = opts.viewW || 640, viewH = opts.viewH || 360;
  // Region of the source that fills the view at 100%, plus a margin so edge
  // effects of the filters fall outside what is shown.
  var margin = 8;
  var cw = Math.min(info.width, even(viewW / f) + margin * 2);
  var ch = Math.min(info.height, even(viewH / f) + margin * 2);
  var cx = Math.round((isFinite(opts.cx) ? opts.cx : 0.5) * info.width - cw / 2);
  var cy = Math.round((isFinite(opts.cy) ? opts.cy : 0.5) * info.height - ch / 2);
  cx = Math.max(0, Math.min(info.width - cw, cx)); cx -= cx % 2;
  cy = Math.max(0, Math.min(info.height - ch, cy)); cy -= cy % 2;
  var ow = even(cw * f), oh = even(ch * f);
  var m = Math.floor(margin * f / 2) * 2;
  var trim = 'crop=' + Math.max(2, ow - 2 * m) + ':' + Math.max(2, oh - 2 * m) + ':' + m + ':' + m;

  var pre = preFilters(info, opts, tools.caps);
  pre.push('crop=' + cw + ':' + ch + ':' + cx + ':' + cy);
  var srcFmt = workFormatFor(info.subsampling);
  var matrix = (info.color && info.color.space) || (info.height >= 720 ? 'bt709' : 'bt601');
  if (info.subsampling === 'rgb') matrix = 'bt709';
  if (!/^(bt709|bt601|smpte170m|bt470bg|bt2020nc|bt2020ncl)$/.test(matrix)) matrix = 'bt709';
  var toRgb = 'scale=in_color_matrix=' + matrix + ',format=rgb24';

  var graph =
    '[0:v:0]' + pre.join(',') + ',format=' + srcFmt + ',split[pa][pb];' +
    '[pa]scale=w=' + ow + ':h=' + oh + ':flags=bicubic+accurate_rnd+full_chroma_int,' + trim + ',' + toRgb + '[before];' +
    buildGraph({
      input: 'pb', srcW: cw, srcH: ch, outW: ow, outH: oh,
      srcFmt: srcFmt, workFmt: 'yuv444p16le', outFmt: 'yuv444p16le',
      detail: detail, caps: tools.caps, sar: null, pre: ''
    }).replace(/\[vout\]$/, '[av]') + ';[av]' + trim + ',' + toRgb + '[after]';

  var dir = opts.outDir || os.tmpdir();
  var stamp = Date.now() + '_' + Math.floor(Math.random() * 1e6);
  var beforePath = path.join(dir, 'faithful_preview_' + stamp + '_a.png');
  var afterPath = path.join(dir, 'faithful_preview_' + stamp + '_b.png');
  var t = Math.max(0, num(opts.time, 0));
  if (info.duration > 0) t = Math.min(t, Math.max(0, info.duration - 0.1));
  var args = ['-hide_banner', '-nostdin', '-y', '-ss', fmtTime(t), '-i', info.file,
    '-filter_complex', graph,
    '-map', '[before]', '-frames:v', '1', '-update', '1', beforePath,
    '-map', '[after]', '-frames:v', '1', '-update', '1', afterPath];
  return exec(tools.ffmpeg, args, { timeout: 120000 }).then(function (r) {
    if (r.code !== 0 || !exists(afterPath)) throw new Error(explain(r.stderr));
    return {
      before: beforePath, after: afterPath,
      width: Math.max(2, ow - 2 * m), height: Math.max(2, oh - 2 * m),
      region: { x: cx, y: cy, w: cw, h: ch }
    };
  });
}

/** Small still of the whole frame, used to pick the preview region. */
function thumbnail(tools, info, opts) {
  opts = opts || {};
  var dir = opts.outDir || os.tmpdir();
  var out = path.join(dir, 'faithful_thumb_' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '.jpg');
  var t = Math.max(0, num(opts.time, 0));
  if (info.duration > 0) t = Math.min(t, Math.max(0, info.duration - 0.1));
  var w = opts.width || 480;
  var args = ['-hide_banner', '-nostdin', '-y', '-ss', fmtTime(t), '-i', info.file,
    '-frames:v', '1', '-vf', 'scale=' + w + ':-2:flags=bicubic', '-q:v', '4', '-update', '1', out];
  return exec(tools.ffmpeg, args, { timeout: 60000 }).then(function (r) {
    if (r.code !== 0 || !exists(out)) throw new Error(explain(r.stderr));
    return out;
  });
}

module.exports = {
  DETAIL: DETAIL,
  TARGETS: TARGETS,
  CODECS: CODECS,
  findFfmpeg: findFfmpeg,
  probe: probe,
  computeSize: computeSize,
  buildGraph: buildGraph,
  plan: plan,
  run: run,
  preview: preview,
  thumbnail: thumbnail,
  removeQuietly: removeQuietly,
  // exposed for tests
  _parseProbeJson: parseProbeJson,
  _parseFfmpegBanner: parseFfmpegBanner,
  _parseList: parseList,
  _parseVersion: parseVersion
};
