#!/usr/bin/env node
/*
 * Faithful Upscale - command line
 *
 *   node cli.js input.mp4 [--target 4k|1440p|2x|WxH] [--detail faithful]
 *                         [--codec prores_hq] [--out result.mov | --out-dir folder]
 *                         [--start seconds --end seconds] [--no-audio]
 *                         [--ffmpeg /path/to/ffmpeg] [--print]
 *
 * Uses the same engine as the Premiere panel.
 */
'use strict';

var engine = require('./engine');

function usage() {
  var lines = [
    'Faithful Upscale',
    '',
    'Usage: node cli.js <input> [options]',
    '',
    '  --target <size>   ' + Object.keys(engine.TARGETS).join(' | ') + ' | WIDTHxHEIGHT   (default 4k)',
    '  --detail <level>  ' + Object.keys(engine.DETAIL).join(' | ') + '   (default faithful)',
    '  --codec <format>  ' + Object.keys(engine.CODECS).join(' | ') + '   (default prores_hq)',
    '  --out <file>      exact output file',
    '  --out-dir <dir>   folder for the output (default: beside the input)',
    '  --start <s>       first second of the source to process',
    '  --end <s>         last second of the source to process',
    '  --no-audio        leave the audio out',
    '  --no-deinterlace  keep interlaced fields as they are',
    '  --ffmpeg <path>   ffmpeg to use',
    '  --print           show the ffmpeg command instead of running it'
  ];
  console.log(lines.join('\n'));
}

function parseArgs(argv) {
  var o = { input: null };
  for (var i = 0; i < argv.length; i++) {
    var a = argv[i];
    if (a === '--target') o.target = argv[++i];
    else if (a === '--detail') o.detail = argv[++i];
    else if (a === '--codec') o.codec = argv[++i];
    else if (a === '--out') o.outPath = argv[++i];
    else if (a === '--out-dir') o.outDir = argv[++i];
    else if (a === '--start') o.start = parseFloat(argv[++i]);
    else if (a === '--end') o.end = parseFloat(argv[++i]);
    else if (a === '--no-audio') o.audio = false;
    else if (a === '--no-deinterlace') o.deinterlace = false;
    else if (a === '--ffmpeg') o.ffmpeg = argv[++i];
    else if (a === '--print') o.print = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.charAt(0) === '-') throw new Error('Unknown option: ' + a);
    else if (!o.input) o.input = a;
    else throw new Error('Only one input file at a time.');
  }
  if (o.target) {
    var m = /^(\d+)x(\d+)$/i.exec(o.target);
    if (m) o.target = { w: parseInt(m[1], 10), h: parseInt(m[2], 10) };
  }
  return o;
}

function quote(arg) {
  return /[\s;'"\[\]()=,]/.test(arg) ? '"' + arg.replace(/"/g, '\\"') + '"' : arg;
}

function main() {
  var opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (opts.help || !opts.input) { usage(); process.exit(opts.help ? 0 : 2); }

  engine.findFfmpeg(opts.ffmpeg).then(function (tools) {
    if (!tools) throw new Error('ffmpeg was not found. Install it, or pass --ffmpeg <path>.');
    return engine.probe(tools, opts.input).then(function (info) {
      var job = engine.plan(tools, info, opts);
      if (opts.print) {
        console.log([tools.ffmpeg].concat(job.args).map(quote).join(' '));
        return null;
      }
      console.error(info.width + ' x ' + info.height + '  ->  ' + job.width + ' x ' + job.height +
        '   detail: ' + job.detail + '   format: ' + job.codec);
      if (job.limited) console.error('Note: this ffmpeg is too old for detail recovery; doing a clean resize only.');
      var last = 0;
      var task = engine.run(tools, job, function (p) {
        var now = Date.now();
        if (now - last < 500) return;
        last = now;
        process.stderr.write('\r' + Math.round(p.fraction * 100) + '%  ' + p.fps.toFixed(1) + ' fps   ');
      });
      process.on('SIGINT', function () { task.cancel(); });
      return task.promise.then(function (res) {
        process.stderr.write('\r100%                    \n');
        console.log(res.outPath);
      });
    });
  }).catch(function (e) {
    console.error('\n' + (e && e.message || e));
    process.exit(1);
  });
}

main();
