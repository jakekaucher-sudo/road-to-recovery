/*
 * Faithful Upscale - Premiere Pro host script (ExtendScript)
 *
 * Runs inside Premiere. The panel calls these functions to find out what is
 * selected and to bring finished files back into the project. Everything is
 * returned as a JSON string because that is all the bridge can carry.
 *
 * ExtendScript is an old dialect of JavaScript: no JSON object, no array
 * helpers, so this file brings its own.
 */

$._FU_ = (function () {

  function quote(s) {
    var out = '"', i, c, code;
    s = String(s);
    for (i = 0; i < s.length; i++) {
      c = s.charAt(i);
      code = s.charCodeAt(i);
      if (c === '"' || c === '\\') out += '\\' + c;
      else if (c === '\n') out += '\\n';
      else if (c === '\r') out += '\\r';
      else if (c === '\t') out += '\\t';
      else if (code < 32 || code === 0x2028 || code === 0x2029) {
        out += '\\u' + ('0000' + code.toString(16)).slice(-4);
      } else out += c;
    }
    return out + '"';
  }

  function stringify(v) {
    var i, parts, k;
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'number') return isFinite(v) ? String(v) : 'null';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'string') return quote(v);
    if (v instanceof Array) {
      parts = [];
      for (i = 0; i < v.length; i++) parts.push(stringify(v[i]));
      return '[' + parts.join(',') + ']';
    }
    if (typeof v === 'object') {
      parts = [];
      for (k in v) {
        if (v.hasOwnProperty(k) && typeof v[k] !== 'function' && v[k] !== undefined) {
          parts.push(quote(k) + ':' + stringify(v[k]));
        }
      }
      return '{' + parts.join(',') + '}';
    }
    return 'null';
  }

  function fail(message) {
    return stringify({ ok: false, error: String(message) });
  }

  function count(list) {
    // Premiere hands back plain arrays in some places and its own
    // collection objects (with numItems) in others.
    if (!list) return 0;
    if (typeof list.length === 'number') return list.length;
    if (typeof list.numItems === 'number') return list.numItems;
    return 0;
  }

  function seconds(t) {
    // Time objects carry seconds; guard against anything unexpected.
    try { return Number(t.seconds); } catch (e) { return NaN; }
  }

  function mediaPathOf(projectItem) {
    try {
      if (!projectItem) return '';
      if (projectItem.isSequence && projectItem.isSequence()) return '';
      var p = projectItem.getMediaPath();
      return p ? String(p) : '';
    } catch (e) { return ''; }
  }

  function isVideoClip(trackItem) {
    try {
      if (trackItem.mediaType !== undefined) return String(trackItem.mediaType) === 'Video';
      return Number(trackItem.type) === 1;
    } catch (e) { return false; }
  }

  function findTrackIndex(seq, trackItem) {
    var t, c, track, clip, id = null;
    try { id = trackItem.nodeId; } catch (e) {}
    var start = seconds(trackItem.start);
    for (t = 0; t < seq.videoTracks.numTracks; t++) {
      track = seq.videoTracks[t];
      for (c = 0; c < track.clips.numItems; c++) {
        clip = track.clips[c];
        if (id && clip.nodeId === id) return t;
        if (!id && clip.name === trackItem.name && Math.abs(seconds(clip.start) - start) < 0.0005) return t;
      }
    }
    return -1;
  }

  function findSequence(id) {
    var i, s;
    try {
      for (i = 0; i < app.project.sequences.numSequences; i++) {
        s = app.project.sequences[i];
        if (s.sequenceID === id) return s;
      }
    } catch (e) {}
    return null;
  }

  function projectSelection() {
    var items = null, ids, i;
    try {
      if (typeof app.getCurrentProjectViewSelection === 'function') {
        items = app.getCurrentProjectViewSelection();
      }
    } catch (e) { items = null; }
    if (!items) {
      try {
        ids = app.getProjectViewIDs();
        for (i = 0; i < count(ids); i++) {
          if (app.getProjectFromViewID(ids[i]).documentID === app.project.documentID) {
            items = app.getProjectViewSelection(ids[i]);
            break;
          }
        }
      } catch (e2) { items = null; }
    }
    return items || [];
  }

  /**
   * What is selected right now: timeline clips first, otherwise clips in the
   * Project panel.
   */
  function getContext() {
    try {
      var out = { ok: true, clips: [], skipped: 0, projectPath: '', sequence: null, playhead: null };
      if (!app.project) return stringify(out);
      try { out.projectPath = String(app.project.path || ''); } catch (e0) {}

      var seq = app.project.activeSequence;
      var seen = {}, i, item, p, id;
      if (seq) {
        out.sequence = {
          id: String(seq.sequenceID),
          name: String(seq.name),
          width: Number(seq.frameSizeHorizontal),
          height: Number(seq.frameSizeVertical)
        };
        try { out.playhead = seconds(seq.getPlayerPosition()); } catch (e1) {}

        var sel = null;
        try { sel = seq.getSelection(); } catch (e2) { sel = null; }
        for (i = 0; i < count(sel); i++) {
          item = sel[i];
          if (!isVideoClip(item)) continue;
          var adjustment = false;
          try { adjustment = item.isAdjustmentLayer(); } catch (e3) {}
          p = adjustment ? '' : mediaPathOf(item.projectItem);
          if (!p) { out.skipped++; continue; }
          id = '';
          try { id = String(item.nodeId); } catch (e4) {}
          if (id && seen[id]) continue;
          if (id) seen[id] = true;
          var speed = 1, reversed = false;
          try { speed = Number(item.getSpeed()); } catch (e5) {}
          try { reversed = !!item.isSpeedReversed(); } catch (e6) {}
          out.clips.push({
            from: 'timeline',
            name: String(item.name),
            path: p,
            nodeId: id,
            track: findTrackIndex(seq, item),
            inSec: seconds(item.inPoint),
            outSec: seconds(item.outPoint),
            startSec: seconds(item.start),
            endSec: seconds(item.end),
            speed: speed,
            reversed: reversed
          });
        }
      }

      if (out.clips.length === 0) {
        var picked = projectSelection();
        for (i = 0; i < count(picked); i++) {
          item = picked[i];
          p = mediaPathOf(item);
          if (!p) { out.skipped++; continue; }
          if (seen[p]) continue;
          seen[p] = true;
          out.clips.push({ from: 'bin', name: String(item.name), path: p });
        }
      }
      return stringify(out);
    } catch (e) {
      return fail(e);
    }
  }

  function samePath(a, b) {
    function norm(s) { return String(s).replace(/\\/g, '/').toLowerCase(); }
    return norm(a) === norm(b);
  }

  function findOrCreateBin(name) {
    var root = app.project.rootItem, i, child;
    for (i = 0; i < root.children.numItems; i++) {
      child = root.children[i];
      if (child.name === name && Number(child.type) === 2) return child;
    }
    return root.createBin(name);
  }

  function findByPath(bin, mediaPath) {
    var i, child;
    for (i = bin.children.numItems - 1; i >= 0; i--) {
      child = bin.children[i];
      if (samePath(mediaPathOf(child), mediaPath)) return child;
    }
    return null;
  }

  function motionOf(clip) {
    var i, comp;
    try {
      for (i = 0; i < clip.components.numItems; i++) {
        comp = clip.components[i];
        if (String(comp.matchName) === 'AE.ADBE Motion') return comp;
      }
    } catch (e) {}
    return null;
  }

  function clipOnTrack(track, startSec, projectItemId) {
    var c, clip;
    for (c = 0; c < track.clips.numItems; c++) {
      clip = track.clips[c];
      if (Math.abs(seconds(clip.start) - startSec) > 0.021) continue;
      try {
        if (!projectItemId || clip.projectItem.nodeId === projectItemId) return clip;
      } catch (e) {}
    }
    return null;
  }

  function trackIsFree(track, startSec, endSec) {
    var c, clip;
    for (c = 0; c < track.clips.numItems; c++) {
      clip = track.clips[c];
      if (seconds(clip.start) < endSec - 0.0005 && seconds(clip.end) > startSec + 0.0005) return false;
    }
    return true;
  }

  /**
   * Imports a finished file and, if asked, lays it on the first free video
   * track above the original clip, lined up with it.
   *
   * a: { path, binName, place, sequenceId, track, startSec, endSec,
   *      inOffset, outOffset, sizeRatio, matchSize, origNodeId }
   */
  function importResult(a) {
    try {
      if (!app.project) return fail('No project is open.');
      var res = { ok: true, imported: false, placed: false, note: '' };

      var bin = findOrCreateBin(a.binName || 'Faithful Upscale');
      if (!bin) return fail('Could not create a bin for the result.');
      app.project.importFiles([a.path], true, bin, false);
      var item = findByPath(bin, a.path);
      if (!item) return fail('Premiere did not import the file.');
      res.imported = true;
      if (!a.place) return stringify(res);

      var seq = findSequence(a.sequenceId);
      if (!seq) { res.note = 'The sequence is no longer open, so the clip was only imported.'; return stringify(res); }

      var target = -1, t;
      for (t = a.track + 1; t < seq.videoTracks.numTracks; t++) {
        if (trackIsFree(seq.videoTracks[t], a.startSec, a.endSec)) { target = t; break; }
      }
      if (target < 0) {
        res.note = 'There is no empty space on a video track above the clip. Add a video track and drag the result from the "' +
          (a.binName || 'Faithful Upscale') + '" bin.';
        return stringify(res);
      }

      var usedInOut = false;
      if (a.outOffset > a.inOffset) {
        item.setInPoint(a.inOffset, 4);
        item.setOutPoint(a.outOffset, 4);
        usedInOut = true;
      }
      var track = seq.videoTracks[target];
      track.overwriteClip(item, a.startSec);
      if (usedInOut) {
        try { item.clearInPoint(); item.clearOutPoint(); } catch (e1) {}
      }

      var itemId = '';
      try { itemId = item.nodeId; } catch (e2) {}
      var placedClip = clipOnTrack(track, a.startSec, itemId);
      res.placed = true;
      res.track = target;
      if (!placedClip) {
        res.note = 'The clip was added to V' + (target + 1) + ' but its position could not be confirmed. Check the timeline; Undo removes it.';
        return stringify(res);
      }

      // Keep the picture the same size on screen: the new clip has more
      // pixels, so its Scale goes down by the same ratio.
      if (a.matchSize && a.sizeRatio > 0) {
        try {
          var orig = null, c, src = seq.videoTracks[a.track];
          for (c = 0; c < src.clips.numItems; c++) {
            if (src.clips[c].nodeId === a.origNodeId) { orig = src.clips[c]; break; }
          }
          var mNew = motionOf(placedClip), mOld = orig ? motionOf(orig) : null;
          if (mNew && mOld) {
            var sOld = mOld.properties[1], sNew = mNew.properties[1];
            if (!sOld.isTimeVarying()) {
              var value = Number(sOld.getValue()) * a.sizeRatio;
              sNew.setValue(value, 1);
              res.scale = value;
            } else {
              res.note = 'The original clip has animated Scale, so the new clip was left at its default size.';
            }
            var pOld = mOld.properties[0], pNew = mNew.properties[0];
            if (!pOld.isTimeVarying()) pNew.setValue(pOld.getValue(), 1);
          }
        } catch (e3) {
          res.note = 'The clip was placed, but its Scale could not be matched to the original. Adjust Scale in Effect Controls if needed.';
        }
      }
      return stringify(res);
    } catch (e) {
      return fail(e);
    }
  }

  return {
    getContext: getContext,
    importResult: function (json) {
      var args;
      try { args = eval('(' + json + ')'); } catch (e) { return fail('Bad request.'); }
      return importResult(args);
    },
    ping: function () {
      var v = '';
      try { v = String(app.version); } catch (e) {}
      return stringify({ ok: true, version: v });
    }
  };
}());
