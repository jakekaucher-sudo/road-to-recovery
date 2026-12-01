/*
 * Faithful Upscale - panel
 *
 * The panel is a small web page hosted inside Premiere Pro. It talks to two
 * things through one "backend" object:
 *   - Premiere itself (host/host.jsx) for the selection and for importing
 *   - the engine (engine/engine.js) which drives ffmpeg
 * Tests swap in their own backend by defining window.__fuBackend first.
 *
 * Written without newer JavaScript syntax because older Premiere versions
 * embed an old browser engine.
 */
(function () {
  'use strict';

  var HANDLE_SECONDS = 1;      // spare footage kept either side of a trimmed clip
  var BIN_NAME = 'Faithful Upscale';
  var POLL_MS = 2000;

  var DETAIL_HINTS = {
    off: 'A clean, sharp resize with nothing added.',
    faithful: 'Restores the sharpness that resizing loses. Safe for any footage.',
    soft: 'Stronger. For footage that looks slightly soft when viewed at 100%.',
    verysoft: 'Strongest. Only for clearly soft footage; sharp footage can end up looking over-sharpened.'
  };

  var AFTER_HINTS = {
    place: 'The result goes on the first free video track above each clip, lined up with it. Your original stays underneath, untouched.',
    import: 'The result appears in the “' + BIN_NAME + '” bin.',
    file: 'The file is saved. Nothing in your project changes.'
  };

  /* ---------------------------------------------------------------- */
  /* Backend inside Premiere                                           */
  /* ---------------------------------------------------------------- */

  function makeCepBackend() {
    var cep = window.__adobe_cep__;
    var nodeRequire = (window.cep_node && window.cep_node.require) || window.require;
    if (!cep || !nodeRequire) return null;

    var path = nodeRequire('path');
    var fs = nodeRequire('fs');
    var os = nodeRequire('os');

    var root = '';
    try {
      root = decodeURI(cep.getSystemPath('extension') || '');
      root = root.replace(/^file:\/\/\/?(?=[A-Za-z]:)/, '').replace(/^file:\/\//, '');
    } catch (e) { root = ''; }
    if (!root && typeof __dirname !== 'undefined') root = __dirname;
    var engine = nodeRequire(path.join(root, 'engine', 'engine.js'));

    function ensureDir(dir) {
      if (fs.existsSync(dir)) return dir;
      ensureDir(path.dirname(dir));
      try { fs.mkdirSync(dir); } catch (e) { if (!fs.existsSync(dir)) throw e; }
      return dir;
    }

    function evalScript(script) {
      return new Promise(function (resolve) { cep.evalScript(script, resolve); });
    }

    function hostCall(fn, arg) {
      var call = '$._FU_.' + fn + '(' + (arg === undefined ? '' : JSON.stringify(JSON.stringify(arg))) + ')';
      return evalScript(call).then(function (text) {
        var data;
        try { data = JSON.parse(text); } catch (e) {
          throw new Error('Premiere did not answer. Close and reopen the panel.');
        }
        if (!data.ok) throw new Error(data.error || 'Premiere reported a problem.');
        return data;
      });
    }

    function dialog(chooseDirectory, title, initial) {
      return new Promise(function (resolve) {
        var res = null;
        try {
          var fsApi = window.cep && window.cep.fs;
          if (fsApi && fsApi.showOpenDialogEx) {
            res = fsApi.showOpenDialogEx(false, chooseDirectory, title, initial || '', []);
          } else if (fsApi && fsApi.showOpenDialog) {
            res = fsApi.showOpenDialog(false, chooseDirectory, title, initial || '', []);
          }
        } catch (e) { res = null; }
        resolve(res && res.data && res.data.length ? String(res.data[0]) : null);
      });
    }

    return {
      platform: process.platform,
      options: { DETAIL: engine.DETAIL, TARGETS: engine.TARGETS, CODECS: engine.CODECS },
      getContext: function () { return hostCall('getContext'); },
      importResult: function (args) { return hostCall('importResult', args); },
      findFfmpeg: function (override) { return engine.findFfmpeg(override); },
      probe: function (tools, file) { return engine.probe(tools, file); },
      plan: function (tools, info, opts) {
        return new Promise(function (resolve) { resolve(engine.plan(tools, info, opts)); });
      },
      run: function (tools, job, onProgress) { return engine.run(tools, job, onProgress); },
      preview: function (tools, info, opts) { return engine.preview(tools, info, opts); },
      thumbnail: function (tools, info, opts) { return engine.thumbnail(tools, info, opts); },
      computeSize: engine.computeSize,
      dirname: function (p) { return path.dirname(p); },
      join: function () { return path.join.apply(path, arguments); },
      ensureDir: function (dir) { return new Promise(function (resolve) { resolve(ensureDir(dir)); }); },
      tmpDir: function () {
        return new Promise(function (resolve) { resolve(ensureDir(path.join(os.tmpdir(), 'FaithfulUpscale'))); });
      },
      remove: function (file) { engine.removeQuietly(file); },
      fileUrl: function (p) {
        var s = String(p).replace(/\\/g, '/');
        if (s.charAt(0) !== '/') s = '/' + s;
        return 'file://' + encodeURI(s).replace(/#/g, '%23').replace(/\?/g, '%3F');
      },
      chooseFolder: function (title, initial) { return dialog(true, title, initial); },
      chooseFile: function (title) { return dialog(false, title, ''); }
    };
  }

  var backend = window.__fuBackend || makeCepBackend();

  /* ---------------------------------------------------------------- */
  /* Small DOM helpers                                                 */
  /* ---------------------------------------------------------------- */

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function show(node, visible) { node.hidden = !visible; }

  function setHint(node, text, kind) {
    node.textContent = text || '';
    node.className = 'hint' + (kind ? ' ' + kind : '');
  }

  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

  function clock(seconds) {
    var s = Math.max(0, Math.round(seconds));
    var m = Math.floor(s / 60);
    if (m >= 60) return Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
    if (m >= 1) return m + ' min ' + (s % 60) + ' s';
    return s + ' s';
  }

  /* ---------------------------------------------------------------- */
  /* State                                                             */
  /* ---------------------------------------------------------------- */

  var settings = {
    target: '4k', detail: 'faithful', range: 'used', after: 'place',
    codec: 'prores_hq', outDir: '', ffmpegPath: ''
  };

  var S = {
    tools: null,          // the ffmpeg that was found
    ctx: null,            // last answer from Premiere
    ctxKey: '',
    infos: {},            // source path -> probed details, or { error }
    probing: {},
    busy: false,
    task: null,
    cancelled: false,
    preview: null,        // files of the preview on screen
    previewCentre: { x: 0.5, y: 0.5 },
    previewSeq: 0
  };

  function loadSettings() {
    try {
      var saved = JSON.parse(window.localStorage.getItem('faithfulUpscale.settings') || '{}');
      Object.keys(settings).forEach(function (k) {
        if (typeof saved[k] === typeof settings[k]) settings[k] = saved[k];
      });
    } catch (e) { /* first run, or storage unavailable */ }
  }

  function saveSettings() {
    try { window.localStorage.setItem('faithfulUpscale.settings', JSON.stringify(settings)); } catch (e) {}
  }

  /* ---------------------------------------------------------------- */
  /* Working out what each selected clip will become                   */
  /* ---------------------------------------------------------------- */

  function clips() { return (S.ctx && S.ctx.clips) || []; }

  function sizeFor(info) {
    try { return backend.computeSize(info.width, info.height, settings.target); } catch (e) { return null; }
  }

  function describe(clip) {
    // -> { state: 'reading' | 'ready' | 'skip' | 'error', text, info, size }
    var info = S.infos[clip.path];
    if (!info) return { state: 'reading', text: 'reading…' };
    if (info.error) return { state: 'error', text: 'can’t read' };
    var size = sizeFor(info);
    if (!size || !size.upscales) {
      return { state: 'skip', text: info.width + '×' + info.height + ' – already this large', info: info };
    }
    return {
      state: 'ready', info: info, size: size,
      text: info.width + '×' + info.height + ' → ' + size.width + '×' + size.height
    };
  }

  function readyClips() {
    return clips().filter(function (c) { return describe(c).state === 'ready'; });
  }

  function probeMissing() {
    if (!S.tools) return;
    clips().forEach(function (clip) {
      var p = clip.path;
      if (S.infos[p] || S.probing[p]) return;
      S.probing[p] = true;
      backend.probe(S.tools, p).then(function (info) {
        S.infos[p] = info;
      }, function (err) {
        S.infos[p] = { error: (err && err.message) || 'unreadable' };
      }).then(function () {
        delete S.probing[p];
        render();
      });
    });
  }

  function defaultOutDir(clip) {
    if (settings.outDir) return settings.outDir;
    if (S.ctx && S.ctx.projectPath) return backend.join(backend.dirname(S.ctx.projectPath), BIN_NAME);
    return backend.join(backend.dirname(clip.path), BIN_NAME);
  }

  function canPlace(clip) {
    return clip.from === 'timeline' && clip.track >= 0 && !clip.reversed &&
      Math.abs((clip.speed || 1) - 1) < 0.001 && !!(S.ctx && S.ctx.sequence);
  }

  /* ---------------------------------------------------------------- */
  /* Rendering the panel                                               */
  /* ---------------------------------------------------------------- */

  function render() {
    var list = clips();
    var title = $('sel-title'), ul = $('sel-list');
    ul.textContent = '';
    show($('sel-empty'), list.length === 0);
    title.textContent = list.length === 0 ? 'Nothing selected' : plural(list.length, 'clip') + ' selected';

    list.forEach(function (clip) {
      var d = describe(clip);
      var li = el('li');
      var name = el('span', 'name', clip.name);
      name.title = clip.path;
      li.appendChild(name);
      li.appendChild(el('span', 'size' + (d.state === 'ready' ? ' ready' : d.state === 'reading' ? '' : ' skip'), d.text));
      ul.appendChild(li);
    });

    var note = '';
    if (S.ctx && S.ctx.skipped > 0) {
      note = plural(S.ctx.skipped, 'selected item') + ' left out (titles, graphics, nested sequences and adjustment layers have no video file to upscale).';
    }
    $('sel-note').textContent = note;
    show($('sel-note'), !!note);

    var anyTimeline = list.some(function (c) { return c.from === 'timeline'; });
    show($('range-field'), anyTimeline || list.length === 0);

    var afterHint = AFTER_HINTS[settings.after] || '';
    if (settings.after === 'place' && list.length && !anyTimeline) {
      afterHint = 'These clips are selected in the Project panel, so the results will be imported into the “' + BIN_NAME + '” bin.';
    }
    $('after-hint').textContent = afterHint;
    $('detail-hint').textContent = DETAIL_HINTS[settings.detail] || '';

    var first = list.length ? list[0] : null;
    var dir = first ? defaultOutDir(first) : (settings.outDir || 'A “' + BIN_NAME + '” folder beside your project');
    $('outdir').textContent = dir;
    $('outdir').title = dir;
    show($('outdir-reset'), !!settings.outDir);
    $('ffmpeg-path').textContent = S.tools ? S.tools.ffmpeg : 'not found';
    $('ffmpeg-path').title = S.tools ? S.tools.ffmpeg + ' (version ' + S.tools.version.text + ')' : '';

    var ready = readyClips().length;
    var go = $('go');
    go.disabled = S.busy || !S.tools || ready === 0;
    go.textContent = S.busy ? 'Working…' : ready > 1 ? 'Upscale ' + ready + ' clips' : 'Upscale';
    $('preview-btn').disabled = S.busy || !S.tools || ready === 0;
    show($('cancel'), S.busy);

    if (!S.busy) {
      var status = '';
      if (S.tools && S.tools.caps && S.tools.caps.full === false) {
        status = 'This copy of ffmpeg is very old, so only the clean resize is available. Update ffmpeg for detail recovery.';
      }
      if (!$('jobs').childNodes.length) setHint($('status'), status, status ? 'error' : '');
    }
  }

  function renderOptions() {
    var o = backend.options;
    var detail = $('detail'), codec = $('codec');
    detail.textContent = '';
    Object.keys(o.DETAIL).forEach(function (k) {
      var opt = el('option', '', o.DETAIL[k].label);
      opt.value = k;
      detail.appendChild(opt);
    });
    codec.textContent = '';
    Object.keys(o.CODECS).forEach(function (k) {
      var available = !S.tools || !S.tools.caps.codecs || S.tools.caps.codecs[k] !== false;
      var opt = el('option', '', o.CODECS[k].label + (available ? '' : ' (not in this ffmpeg)'));
      opt.value = k;
      opt.disabled = !available;
      codec.appendChild(opt);
    });
    if (!o.DETAIL[settings.detail]) settings.detail = 'faithful';
    if (!o.CODECS[settings.codec]) settings.codec = 'prores_hq';
    if (S.tools && S.tools.caps.codecs && S.tools.caps.codecs[settings.codec] === false) {
      var usable = Object.keys(o.CODECS).filter(function (k) { return S.tools.caps.codecs[k] !== false; });
      if (usable.length) settings.codec = usable[0];
    }
    detail.value = settings.detail;
    codec.value = settings.codec;
    $('after').value = settings.after;
    var radios = document.getElementsByName('range');
    for (var i = 0; i < radios.length; i++) radios[i].checked = radios[i].value === settings.range;
    setTarget(settings.target, true);
  }

  function setTarget(value, quiet) {
    var buttons = $('target').getElementsByTagName('button');
    var found = false, i;
    for (i = 0; i < buttons.length; i++) if (buttons[i].getAttribute('data-value') === value) found = true;
    if (!found) value = '4k';
    for (i = 0; i < buttons.length; i++) {
      var on = buttons[i].getAttribute('data-value') === value;
      buttons[i].setAttribute('aria-checked', on ? 'true' : 'false');
      buttons[i].tabIndex = on ? 0 : -1;
    }
    settings.target = value;
    if (!quiet) { saveSettings(); clearPreview(); render(); }
  }

  /* ---------------------------------------------------------------- */
  /* ffmpeg                                                            */
  /* ---------------------------------------------------------------- */

  function detectFfmpeg() {
    return backend.findFfmpeg(settings.ffmpegPath || undefined).then(function (tools) {
      S.tools = tools;
      show($('setup'), !tools);
      if (!tools) {
        var mac = backend.platform === 'darwin';
        show($('setup-mac'), mac);
        show($('setup-win'), !mac);
      }
      renderOptions();
      render();
      probeMissing();
      return tools;
    });
  }

  /* ---------------------------------------------------------------- */
  /* Selection                                                         */
  /* ---------------------------------------------------------------- */

  function refreshContext() {
    return backend.getContext().then(function (ctx) {
      var key = JSON.stringify(ctx.clips) + '|' + ctx.skipped + '|' + ctx.projectPath;
      var changed = key !== S.ctxKey;
      S.ctx = ctx;
      if (changed) {
        S.ctxKey = key;
        clearPreview();
        render();
        probeMissing();
      }
    }, function (err) {
      if (!S.ctx) setHint($('status'), err.message, 'error');
    });
  }

  /* ---------------------------------------------------------------- */
  /* Preview                                                           */
  /* ---------------------------------------------------------------- */

  function clearPreview() {
    S.previewSeq++;
    if (S.preview) {
      backend.remove(S.preview.before);
      backend.remove(S.preview.after);
      backend.remove(S.preview.thumb);
      S.preview = null;
    }
    show($('preview-area'), false);
    show($('preview-hint'), true);
    setHint($('preview-msg'), '');
    $('preview-btn').textContent = 'Show preview';
  }

  function previewTime(clip, info) {
    if (clip.from === 'timeline') {
      var p = S.ctx ? S.ctx.playhead : null;
      if (typeof p === 'number' && p >= clip.startSec && p < clip.endSec) {
        return clip.inSec + (p - clip.startSec) * (clip.speed || 1);
      }
      return (clip.inSec + clip.outSec) / 2;
    }
    return info.duration > 0 ? Math.min(info.duration / 2, 5) : 0;
  }

  function showPreview(keepThumb) {
    var list = readyClips();
    if (!list.length || !S.tools) return;
    var clip = list[0], info = S.infos[clip.path];
    var seq = ++S.previewSeq;
    var time = previewTime(clip, info);
    var area = $('preview-area');
    show(area, true);
    show($('preview-hint'), false);
    var viewW = Math.max(240, Math.min(1200, $('compare').parentNode.clientWidth || 340));
    var viewH = Math.round(viewW * 9 / 16 / 2) * 2;
    setHint($('preview-msg'), 'Rendering a frame…');
    $('preview-btn').disabled = true;

    var old = S.preview;
    backend.tmpDir().then(function (dir) {
      var thumb = keepThumb && old && old.thumb
        ? Promise.resolve(old.thumb)
        : backend.thumbnail(S.tools, info, { time: time, outDir: dir, width: 384 });
      return Promise.all([
        backend.preview(S.tools, info, {
          target: settings.target, detail: settings.detail, time: time,
          cx: S.previewCentre.x, cy: S.previewCentre.y, viewW: viewW, viewH: viewH, outDir: dir
        }),
        thumb
      ]);
    }).then(function (res) {
      if (seq !== S.previewSeq) { // settings changed while rendering
        backend.remove(res[0].before); backend.remove(res[0].after);
        if (!(keepThumb && old && old.thumb === res[1])) backend.remove(res[1]);
        return;
      }
      if (old) {
        backend.remove(old.before); backend.remove(old.after);
        if (old.thumb !== res[1]) backend.remove(old.thumb);
      }
      var p = res[0];
      S.preview = { before: p.before, after: p.after, thumb: res[1] };
      var compare = $('compare');
      compare.style.width = p.width + 'px';
      compare.style.maxWidth = '100%';
      ['img-after', 'img-before'].forEach(function (id) {
        $(id).style.width = p.width + 'px';
        $(id).style.height = p.height + 'px';
      });
      $('img-after').src = backend.fileUrl(p.after);
      $('img-before').src = backend.fileUrl(p.before);
      $('thumb-img').src = backend.fileUrl(res[1]);
      var box = $('thumb-box');
      box.style.left = (p.region.x / info.width * 100) + '%';
      box.style.top = (p.region.y / info.height * 100) + '%';
      box.style.width = (p.region.w / info.width * 100) + '%';
      box.style.height = (p.region.h / info.height * 100) + '%';
      setDivider(0.5);
      setHint($('preview-msg'), '');
      $('preview-btn').textContent = 'Update preview';
    }, function (err) {
      if (seq !== S.previewSeq) return;
      setHint($('preview-msg'), 'Preview failed. ' + ((err && err.message) || ''), 'error');
    }).then(function () {
      render();
    });
  }

  function setDivider(fraction) {
    var f = Math.max(0, Math.min(1, fraction));
    $('clip-before').style.width = (f * 100) + '%';
    $('divider').style.left = (f * 100) + '%';
    $('compare').setAttribute('aria-valuenow', String(Math.round(f * 100)));
    S.divider = f;
  }

  function wirePreview() {
    var compare = $('compare');
    var dragging = false;
    function at(evt) {
      var r = compare.getBoundingClientRect();
      if (r.width > 0) setDivider((evt.clientX - r.left) / r.width);
    }
    compare.addEventListener('mousedown', function (e) { dragging = true; at(e); e.preventDefault(); compare.focus(); });
    window.addEventListener('mousemove', function (e) { if (dragging) at(e); });
    window.addEventListener('mouseup', function () { dragging = false; });
    compare.addEventListener('keydown', function (e) {
      var step = e.shiftKey ? 0.1 : 0.02;
      if (e.key === 'ArrowLeft') { setDivider((S.divider || 0.5) - step); e.preventDefault(); }
      else if (e.key === 'ArrowRight') { setDivider((S.divider || 0.5) + step); e.preventDefault(); }
    });
    $('thumb').addEventListener('click', function (e) {
      if (S.busy) return;
      var r = $('thumb').getBoundingClientRect();
      if (!r.width || !r.height) return;
      S.previewCentre = {
        x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
        y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))
      };
      showPreview(true);
    });
    $('preview-btn').addEventListener('click', function () { showPreview(false); });
  }

  /* ---------------------------------------------------------------- */
  /* Running jobs                                                      */
  /* ---------------------------------------------------------------- */

  function jobRow(clip) {
    var li = el('li');
    var top = el('div', 'job-top');
    top.appendChild(el('span', 'job-name', clip.name));
    var state = el('span', 'job-state', 'waiting');
    top.appendChild(state);
    li.appendChild(top);
    var bar = el('div', 'bar');
    var fill = el('i');
    bar.appendChild(fill);
    li.appendChild(bar);
    var note = el('div', 'job-note');
    li.appendChild(note);
    $('jobs').appendChild(li);
    return {
      set: function (text, kind) {
        state.textContent = text;
        state.className = 'job-state' + (kind ? ' ' + kind : '');
        li.className = kind || '';
      },
      progress: function (fraction) { fill.style.width = Math.round(fraction * 100) + '%'; },
      note: function (text, kind) {
        note.textContent = text || '';
        note.className = 'job-note' + (kind ? ' ' + kind : '');
      }
    };
  }

  function processClip(clip, row, ctx) {
    var info = S.infos[clip.path];
    var place = settings.after === 'place' && canPlace(clip);
    var trimmed = clip.from === 'timeline' && settings.range === 'used';
    var opts = {
      target: settings.target, detail: settings.detail, codec: settings.codec,
      outDir: defaultOutDir(clip),
      // A copy placed on the timeline is picture only, so it can never
      // overwrite audio that is already there.
      audio: !place
    };
    if (trimmed) {
      opts.start = Math.max(0, clip.inSec - HANDLE_SECONDS);
      opts.end = clip.outSec + HANDLE_SECONDS;
    }

    var job;
    return backend.ensureDir(opts.outDir).then(function () {
      return backend.plan(S.tools, info, opts);
    }).then(function (planned) {
      job = planned;
      row.set('0%');
      S.task = backend.run(S.tools, job, function (p) {
        row.progress(p.fraction);
        var left = p.fraction > 0.02 ? clock(p.elapsed * (1 - p.fraction) / p.fraction) + ' left' : '';
        row.set(Math.round(p.fraction * 100) + '%' + (left ? ' · ' + left : ''));
      });
      return S.task.promise;
    }).then(function () {
      S.task = null;
      row.progress(1);
      if (settings.after === 'file') {
        row.set('saved', 'done');
        row.note(job.outPath);
        return;
      }
      row.set('importing…');
      return backend.importResult({
        path: job.outPath,
        binName: BIN_NAME,
        place: place,
        sequenceId: ctx.sequence ? ctx.sequence.id : '',
        track: clip.track,
        startSec: clip.startSec,
        endSec: clip.endSec,
        inOffset: place ? clip.inSec - job.start : 0,
        outOffset: place ? clip.outSec - job.start : 0,
        sizeRatio: info.width / job.width,
        matchSize: true,
        origNodeId: clip.nodeId || ''
      }).then(function (res) {
        var note = res.note || '';
        if (res.placed) {
          row.set('on V' + (res.track + 1), 'done');
        } else {
          row.set('imported', 'done');
          if (!note && settings.after === 'place' && clip.from === 'timeline' && !place) {
            note = 'This clip has a speed change, so the result was imported into the “' + BIN_NAME +
              '” bin for you to place by hand.';
          }
        }
        row.note(note || job.outPath);
      }, function (err) {
        row.set('saved', 'done');
        row.note('Saved, but Premiere could not import it (' + err.message + '). File: ' + job.outPath, 'error');
      });
    });
  }

  function startJobs() {
    if (S.busy || !S.tools) return;
    var list = readyClips();
    if (!list.length) return;
    var ctx = S.ctx;
    S.busy = true;
    S.cancelled = false;
    $('jobs').textContent = '';
    setHint($('status'), '');
    var rows = list.map(jobRow);
    render();

    var done = 0, failed = 0, started = Date.now();
    var chain = Promise.resolve();
    list.forEach(function (clip, i) {
      chain = chain.then(function () {
        if (S.cancelled) { rows[i].set('cancelled'); return; }
        return processClip(clip, rows[i], ctx).then(function () {
          done++;
        }, function (err) {
          S.task = null;
          if (err && err.cancelled) { rows[i].set('cancelled'); return; }
          failed++;
          rows[i].set('failed', 'failed');
          rows[i].note((err && err.message) || 'Something went wrong.', 'error');
        });
      });
    });
    chain.then(function () {
      S.busy = false;
      S.task = null;
      var text;
      if (S.cancelled) text = 'Cancelled. ' + (done ? plural(done, 'clip') + ' finished before that.' : '');
      else if (failed && !done) text = 'Nothing was upscaled. See the message above.';
      else if (failed) text = plural(done, 'clip') + ' done, ' + failed + ' failed.';
      else text = 'Done in ' + clock((Date.now() - started) / 1000) + '.';
      render();
      setHint($('status'), text, failed ? 'error' : S.cancelled ? '' : 'ok');
      refreshContext();
    });
  }

  function cancelJobs() {
    S.cancelled = true;
    if (S.task) S.task.cancel();
  }

  /* ---------------------------------------------------------------- */
  /* Wiring                                                            */
  /* ---------------------------------------------------------------- */

  function wire() {
    $('target').addEventListener('click', function (e) {
      var node = e.target;
      while (node && node !== this && !node.getAttribute('data-value')) node = node.parentNode;
      if (node && node !== this) setTarget(node.getAttribute('data-value'));
    });
    $('target').addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      var buttons = Array.prototype.slice.call(this.getElementsByTagName('button'));
      var index = buttons.map(function (b) { return b.getAttribute('data-value'); }).indexOf(settings.target);
      var next = buttons[(index + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
      setTarget(next.getAttribute('data-value'));
      next.focus();
      e.preventDefault();
    });
    $('detail').addEventListener('change', function () {
      settings.detail = this.value; saveSettings(); clearPreview(); render();
    });
    $('codec').addEventListener('change', function () { settings.codec = this.value; saveSettings(); });
    $('after').addEventListener('change', function () { settings.after = this.value; saveSettings(); render(); });
    var radios = document.getElementsByName('range');
    for (var i = 0; i < radios.length; i++) {
      radios[i].addEventListener('change', function () {
        if (this.checked) { settings.range = this.value; saveSettings(); }
      });
    }
    $('refresh').addEventListener('click', function () { S.ctxKey = ''; refreshContext(); });
    $('go').addEventListener('click', startJobs);
    $('cancel').addEventListener('click', cancelJobs);

    $('outdir-choose').addEventListener('click', function () {
      backend.chooseFolder('Save upscaled files in', settings.outDir).then(function (dir) {
        if (dir) { settings.outDir = dir; saveSettings(); render(); }
      });
    });
    $('outdir-reset').addEventListener('click', function () { settings.outDir = ''; saveSettings(); render(); });

    function locate() {
      backend.chooseFile('Locate ffmpeg').then(function (file) {
        if (!file) return;
        settings.ffmpegPath = file;
        saveSettings();
        setHint($('setup-msg'), 'Checking…');
        detectFfmpeg().then(function (tools) {
          setHint($('setup-msg'), tools ? '' : 'That file did not work as ffmpeg. Choose the file named ffmpeg.', tools ? '' : 'error');
        });
      });
    }
    $('ffmpeg-choose').addEventListener('click', locate);
    $('setup-locate').addEventListener('click', locate);
    $('setup-retry').addEventListener('click', function () {
      setHint($('setup-msg'), 'Checking…');
      detectFfmpeg().then(function (tools) {
        setHint($('setup-msg'), tools ? '' : 'Still not found. If you just installed it, restart Premiere Pro and try again.', tools ? '' : 'error');
      });
    });

    var copies = document.querySelectorAll('code.copy');
    for (var c = 0; c < copies.length; c++) {
      copies[c].addEventListener('click', function () {
        var range = document.createRange();
        range.selectNodeContents(this);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        try { document.execCommand('copy'); setHint($('setup-msg'), 'Copied.', 'ok'); } catch (e) {}
      });
    }

    wirePreview();
  }

  function start() {
    if (!backend) {
      document.body.textContent = 'Faithful Upscale runs inside Adobe Premiere Pro (Window > Extensions > Faithful Upscale).';
      return;
    }
    loadSettings();
    renderOptions();
    wire();
    render();
    detectFfmpeg();
    refreshContext();
    window.setInterval(function () {
      if (!S.busy && !document.hidden) refreshContext();
    }, POLL_MS);
    window.addEventListener('beforeunload', function () {
      if (S.task) S.task.cancel();
      clearPreview();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}());
