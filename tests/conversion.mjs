import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ConversionError,
  buildConversionPlans,
  browserCompatibleStreamInfo,
  classifyConversionError,
  parseStreamInfo,
  tryCommands
} from '../src/utils/ffmpeg.js';

const require = createRequire(import.meta.url);
const createCore = require('@ffmpeg/core');
const dir = mkdtempSync(join(tmpdir(), 'mov2mp4-test-'));
const core = await createCore({ wasmBinary: readFileSync(require.resolve('@ffmpeg/core/wasm')) });
let logs = [];
core.setLogger(({ message }) => logs.push(message));

// Match the production worker: core supplies its own default args, including -y.
const engine = {
  exec: async (args) => {
    core.exec(...args);
    const code = core.ret;
    core.reset();
    return code;
  }
};

const probe = (path) => JSON.parse(execFileSync('ffprobe', [
  '-v', 'error', '-show_streams', '-of', 'json', path
])).streams;
const saveOutput = (name) => {
  const path = join(dir, name);
  writeFileSync(path, core.FS.readFile('output.mp4'));
  return path;
};
const removeFile = (name) => {
  try { core.FS.unlink(name); } catch {}
};

// Mirrors the production verify hook: the pinned core has no ffprobe, so
// `ffmpeg -i <output>` prints the stream info to the log (exits non-zero by design).
const verifyOutput = async () => {
  logs = [];
  core.exec('-i', 'output.mp4');
  core.reset();
  return browserCompatibleStreamInfo(parseStreamInfo(logs));
};

const input = join(dir, 'fixture.mov');
execFileSync('ffmpeg', [
  '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=12',
  '-f', 'lavfi', '-i', 'sine=frequency=440',
  '-t', '1', '-c:v', 'libx264', '-c:a', 'pcm_s16le', input
]);

for (const mode of ['fastest', 'balanced']) {
  core.FS.writeFile('input.mov', readFileSync(input));
  const attempts = [];
  logs = [];
  const plans = buildConversionPlans('input.mov', 'output.mp4', mode);
  const method = await tryCommands(engine, plans, () => logs.slice(-10).join('\n'), (label) => {
    attempts.push(label);
    logs = [];
  });
  const streams = probe(saveOutput(`${mode}.mp4`));
  const video = streams.find((stream) => stream.codec_type === 'video');
  assert.equal(video.codec_name, 'h264');
  assert.equal(video.pix_fmt, 'yuv420p');
  assert(streams.some((stream) => stream.codec_name === 'aac'), 'Source audio must survive conversion');
  if (mode === 'balanced') {
    assert.equal(attempts.length, 1);
    assert(!plans[0].args.includes('copy'));
  } else {
    assert(attempts.length > 1, 'PCM fixture should exercise fallback');
  }
  removeFile('output.mp4');
  removeFile('input.mov');
  console.log(`${mode}: ${method}, H.264 yuv420p video and AAC audio verified`);
}

// Direct stream copy: an H.264/AAC source must succeed on the first plan in fastest mode.
const copyInput = join(dir, 'copyable.mov');
execFileSync('ffmpeg', [
  '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=12',
  '-f', 'lavfi', '-i', 'sine=frequency=440',
  '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', copyInput
]);
core.FS.writeFile('input.mov', readFileSync(copyInput));
logs = [];
const copyAttempts = [];
const copyMethod = await tryCommands(
  engine,
  buildConversionPlans('input.mov', 'output.mp4', 'fastest', { verifyOutput }),
  () => logs.slice(-10).join('\n'),
  (label) => { copyAttempts.push(label); logs = []; }
);
assert.equal(copyMethod, 'Direct stream copy (no re-encode)');
assert.equal(copyAttempts.length, 1, 'H.264/AAC source must not need a re-encode fallback');
assert.equal(await verifyOutput(), true, 'probe must accept the copied H.264/AAC output');
const copyStreams = probe(saveOutput('copy-fastest.mp4'));
assert.equal(copyStreams.find((stream) => stream.codec_type === 'video').codec_name, 'h264');
assert(copyStreams.some((stream) => stream.codec_name === 'aac'), 'Copied audio must survive remux');
removeFile('output.mp4');
removeFile('input.mov');
console.log('Direct copy: H.264/AAC source remuxes on the first plan without re-encoding');

// Stream copy can succeed with codecs no browser can play: MJPEG remuxes into MP4
// (tag mp4v) with exit code 0, so verification must reject it and fall through.
const mjpegCopyInput = join(dir, 'mjpeg-copy.mov');
execFileSync('ffmpeg', [
  '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10',
  '-f', 'lavfi', '-i', 'sine=frequency=440',
  '-t', '1', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj422p', '-c:a', 'aac', mjpegCopyInput
]);
core.FS.writeFile('input.mov', readFileSync(mjpegCopyInput));
logs = [];
const mjpegCopyAttempts = [];
const mjpegCopyMethod = await tryCommands(
  engine,
  buildConversionPlans('input.mov', 'output.mp4', 'fastest', { verifyOutput }),
  () => logs.slice(-10).join('\n'),
  (label) => { mjpegCopyAttempts.push(label); logs = []; }
);
assert.equal(mjpegCopyMethod, 'Fast re-encode (H.264/AAC ultrafast)');
assert.equal(mjpegCopyAttempts.length, 2, 'incompatible stream copy must fall through to re-encode');
assert.equal(mjpegCopyAttempts[0], 'Direct stream copy (no re-encode)');
const mjpegCopyStreams = probe(saveOutput('mjpeg-copy-fastest.mp4'));
const mjpegCopyVideo = mjpegCopyStreams.find((stream) => stream.codec_type === 'video');
assert.equal(mjpegCopyVideo.codec_name, 'h264');
assert.equal(mjpegCopyVideo.pix_fmt, 'yuv420p');
assert(mjpegCopyStreams.some((stream) => stream.codec_name === 'aac'));
assert.equal(await verifyOutput(), true, 're-encoded output must pass the probe');
removeFile('output.mp4');
removeFile('input.mov');
console.log('Verified copy: MJPEG stream copy is rejected by the probe and re-encoded to H.264/AAC');

const oddInput = join(dir, 'odd-mjpeg.mov');
execFileSync('ffmpeg', [
  '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc=size=161x121:rate=12',
  '-f', 'lavfi', '-i', 'sine=frequency=440',
  '-t', '1', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj422p', '-q:v', '3',
  '-c:a', 'pcm_s16le', oddInput
]);
core.FS.writeFile('input.mov', readFileSync(oddInput));
logs = [];
const oddAttempts = [];
const oddMethod = await tryCommands(
  engine,
  buildConversionPlans('input.mov', 'output.mp4', 'fastest'),
  () => logs.slice(-10).join('\n'),
  (label) => { oddAttempts.push(label); logs = []; }
);
const oddStreams = probe(saveOutput('odd-fastest.mp4'));
const oddVideo = oddStreams.find((stream) => stream.codec_type === 'video');
assert.equal(oddMethod, 'Fast re-encode (H.264/AAC ultrafast)');
assert.equal(oddAttempts.length, 2);
assert.equal(oddVideo.codec_name, 'h264');
assert.equal(oddVideo.pix_fmt, 'yuv420p');
assert.equal(oddVideo.width, 162);
assert.equal(oddVideo.height, 122);
assert(oddStreams.some((stream) => stream.codec_name === 'aac'));
removeFile('output.mp4');
removeFile('input.mov');
console.log('Odd MJPEG: fastest now produces H.264 yuv420p at 162x122 with AAC audio');

core.FS.writeFile('input.mov', readFileSync(oddInput));
logs = [];
const oddBalancedAttempts = [];
const oddBalancedMethod = await tryCommands(
  engine,
  buildConversionPlans('input.mov', 'output.mp4', 'balanced'),
  () => logs.slice(-10).join('\n'),
  (label) => { oddBalancedAttempts.push(label); logs = []; }
);
const oddBalancedStreams = probe(saveOutput('odd-balanced.mp4'));
const oddBalancedVideo = oddBalancedStreams.find((stream) => stream.codec_type === 'video');
assert.equal(oddBalancedMethod, 'Compatibility export (H.264/AAC)');
assert.equal(oddBalancedAttempts.length, 1);
assert.equal(oddBalancedVideo.codec_name, 'h264');
assert.equal(oddBalancedVideo.pix_fmt, 'yuv420p');
assert.equal(oddBalancedVideo.width, 162);
assert.equal(oddBalancedVideo.height, 122);
assert(oddBalancedStreams.some((stream) => stream.codec_name === 'aac'));
removeFile('output.mp4');
removeFile('input.mov');
console.log('Odd MJPEG [balanced]: first H.264 plan pads to 162x122 with AAC audio');

core.FS.writeFile('input.mov', new TextEncoder().encode('this is not a QuickTime movie'));
for (const mode of ['fastest', 'balanced']) {
  logs = [];
  const attempts = [];
  const plans = buildConversionPlans('input.mov', 'output.mp4', mode);
  await assert.rejects(
    tryCommands(engine, plans, () => logs.slice(-10).join('\n'), (label) => {
      attempts.push(label);
      logs = [];
    }),
    (error) => {
      assert(error instanceof ConversionError);
      assert.equal(error.fatal, false);
      assert.equal(error.attempts.length, plans.length);
      assert.equal(classifyConversionError(error), 'unsupported_or_invalid_source_media');
      assert(error.message.includes('moov atom not found') || error.message.includes('Invalid data found'));
      return true;
    }
  );
  assert.equal(attempts.length, plans.length);
  removeFile('output.mp4');
  console.log(`Invalid MOV [${mode}]: all attempts preserved and classified as source media, not memory`);
}
removeFile('input.mov');

let cancelled = false;
let count = 0;
await assert.rejects(
  tryCommands({
    exec: async () => {
      count += 1;
      cancelled = true;
      throw Error('terminated');
    }
  }, [{ label: 'first', args: [] }, { label: 'second', args: [] }], () => '', () => {}, () => cancelled),
  (error) => {
    assert(error instanceof ConversionError);
    assert.equal(error.cancelled, true);
    return true;
  }
);
assert.equal(count, 1, 'Cancellation must stop fallback attempts');
console.log('Cancellation stops fallback attempts without a fatal conversion error');

const { uniqueArchiveName } = await import('../src/utils/video.js');
const { default: JSZip } = await import('jszip');
const used = new Set();
const zip = new JSZip();
for (const [index, name] of ['clip.mp4', 'clip.mp4', 'CLIP.mp4', 'clip-2.mp4'].entries()) {
  zip.file(uniqueArchiveName(name, used), String(index));
}
const restored = await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }));
assert.equal(Object.keys(restored.files).length, 4);
assert.deepEqual(
  await Promise.all(Object.values(restored.files).map((file) => file.async('string'))),
  ['0', '1', '2', '3']
);
console.log('ZIP collisions: all four files survive round-trip');
