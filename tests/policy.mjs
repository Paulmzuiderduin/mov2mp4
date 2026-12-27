import assert from 'node:assert/strict';
import {
  ConversionError,
  buildConversionPlans,
  buildFriendlyErrorSummary,
  classifyConversionError,
  classifyConversionFailure,
  browserCompatibleStreamInfo,
  getOverviewStatus,
  hasFatalMemorySignature,
  normalizeErrorMessage,
  parseStreamInfo,
  toConversionError,
  tryCommands
} from '../src/utils/ffmpeg.js';
import {
  MAX_CONSECUTIVE_FAILURES,
  MAX_FILE_SIZE_BYTES,
  MAX_RETAINED_OUTPUT_BYTES,
  exceedsRetainedOutputLimit,
  getBatchStopNotice,
  getBatchStopReason,
  getFileRejectionReason,
  getRetainedOutputBytes
} from '../src/utils/conversionPolicy.js';
import { fileBaseName, formatBytes, safeDownloadName } from '../src/utils/video.js';

const acceptPattern = /\.mov$/i;
assert.equal(getFileRejectionReason({ name: 'clip.mov', size: 1024 }, acceptPattern), '');
assert.equal(getFileRejectionReason({ name: 'clip.txt', size: 1024 }, acceptPattern), 'unsupported_file_extension');
assert.equal(getFileRejectionReason({ name: 'empty.mov', size: 0 }, acceptPattern), 'empty_file');
assert.equal(getFileRejectionReason({ name: 'large.mov', size: MAX_FILE_SIZE_BYTES + 1 }, acceptPattern), 'file_too_large');
assert.equal(getFileRejectionReason({ name: 'limit.mov', size: MAX_FILE_SIZE_BYTES }, acceptPattern), '');
console.log('File policy: valid, extension, empty and size boundary cases verified');

assert.equal(getRetainedOutputBytes([
  { status: 'done', outputBytes: 100 },
  { status: 'done', outputBytes: 250 },
  { status: 'queued', outputBytes: 999 },
  { status: 'done', outputBytes: Number.NaN }
]), 350);
assert.equal(getBatchStopReason(), '');
assert.equal(getBatchStopReason({ fatal: true }), 'fatal_error');
assert.equal(getBatchStopReason({ retainedOutputBytes: MAX_RETAINED_OUTPUT_BYTES }), 'output_memory_limit');
assert.equal(getBatchStopReason({ consecutiveFailures: MAX_CONSECUTIVE_FAILURES }), 'consecutive_failures');
assert.equal(getBatchStopReason({
  fatal: true,
  retainedOutputBytes: MAX_RETAINED_OUTPUT_BYTES,
  consecutiveFailures: MAX_CONSECUTIVE_FAILURES
}), 'fatal_error');
console.log('Batch policy: retained bytes, thresholds and stop priority verified');

assert.equal(
  classifyConversionFailure('moov atom not found | Invalid data found | Aborted()'),
  'unsupported_or_invalid_source_media'
);
assert.equal(
  classifyConversionFailure('RuntimeError: memory access out of bounds'),
  'browser_memory_limit'
);
assert.equal(classifyConversionFailure('Aborted()'), 'conversion_failed_unknown_reason');
assert.equal(
  classifyConversionError(new ConversionError('Failed to fetch', { stage: 'engine_load', fatal: true })),
  'converter_engine_load_failed'
);
assert.equal(
  classifyConversionError(new ConversionError('worker stopped', { stage: 'conversion', fatal: true })),
  'converter_engine_crashed'
);
assert.equal(
  classifyConversionError(new ConversionError('decoder worker terminated', { stage: 'conversion', fatal: true })),
  'converter_engine_crashed'
);
assert(!buildFriendlyErrorSummary('moov atom not found | Aborted()', 'fastest').includes('too heavy'));
console.log('Diagnostics: source errors are not mislabeled as memory or engine failures');

const commands = [
  { label: 'first', args: ['first'] },
  { label: 'second', args: ['second'] }
];
let tail = '';
await assert.rejects(
  tryCommands(
    { exec: async () => 1 },
    commands,
    () => tail,
    (label) => { tail = `${label} detail`; }
  ),
  (error) => {
    assert(error instanceof ConversionError);
    assert.equal(error.fatal, false);
    assert.equal(error.attempts.length, 2);
    assert(error.message.includes('first detail'));
    assert(error.message.includes('second detail'));
    return true;
  }
);
console.log('Fallback diagnostics: every ordinary attempt and log tail is preserved');

let rejectedCalls = 0;
await assert.rejects(
  tryCommands({
    exec: async () => {
      rejectedCalls += 1;
      throw new Error('worker crashed');
    }
  }, commands, () => ''),
  (error) => {
    assert.equal(error.fatal, true);
    assert.equal(error.attempts.length, 1);
    return true;
  }
);
assert.equal(rejectedCalls, 1, 'A rejected exec must not trigger more fallback attempts');

let fatalAfterFallbackCalls = 0;
await assert.rejects(
  tryCommands({
    exec: async () => {
      fatalAfterFallbackCalls += 1;
      if (fatalAfterFallbackCalls === 1) return 1;
      throw new Error('worker crashed');
    }
  }, commands, () => 'first ordinary detail'),
  (error) => {
    assert.equal(error.fatal, true);
    assert.equal(error.attempts.length, 2);
    assert(error.message.includes('first ordinary detail'));
    assert(error.message.includes('second failed. worker crashed'));
    return true;
  }
);
assert.equal(fatalAfterFallbackCalls, 2);
console.log('Fatal diagnostics: earlier fallback logs survive a later worker failure');

let memoryCalls = 0;
await assert.rejects(
  tryCommands(
    { exec: async () => { memoryCalls += 1; return 1; } },
    commands,
    () => 'RuntimeError: memory access out of bounds',
    () => {}
  ),
  (error) => {
    assert.equal(error.fatal, true);
    assert.equal(classifyConversionError(error), 'browser_memory_limit');
    return true;
  }
);
assert.equal(memoryCalls, 1, 'An explicit memory failure must stop the fallback chain');
assert.equal(toConversionError(new Error('Cannot enlarge memory arrays'), { stage: 'input_read' }).fatal, true);
console.log('Fatal handling: rejected exec and explicit memory errors stop immediately');

const fastestPlans = buildConversionPlans('input.mov', 'output.mp4', 'fastest');
assert.equal(fastestPlans.length, 3);
assert(!fastestPlans.some((plan) => plan.args.includes('mpeg4')), 'MPEG-4 Part 2 plan must be replaced by H.264');
assert.equal(fastestPlans[2].label, 'Fast fallback (H.264/AAC veryfast)');
for (const plan of fastestPlans.slice(1)) {
  assert(plan.args.includes('yuv420p'), `${plan.label} must force yuv420p`);
  assert(plan.args.includes('pad=ceil(iw/2)*2:ceil(ih/2)*2'), `${plan.label} must pad odd dimensions`);
  assert(plan.args.includes('0:v:0'), `${plan.label} must map video explicitly`);
  assert(plan.args.includes('0:a?'), `${plan.label} must map audio explicitly`);
  assert(plan.args.includes('libx264') && plan.args.includes('aac'), `${plan.label} must export H.264/AAC`);
}
assert.equal(typeof fastestPlans[0].verify, 'undefined', 'verify hook is optional');
const verifiedPlans = buildConversionPlans('input.mov', 'output.mp4', 'fastest', { verifyOutput: async () => true });
assert.equal(typeof verifiedPlans[0].verify, 'function', 'direct copy carries the verify hook when provided');
console.log('Fastest plans: H.264-only fallback chain, safeguards and optional verify hook verified');

const balancedPlans = buildConversionPlans('input.mov', 'output.mp4', 'balanced');
assert.equal(balancedPlans.length, 2);
assert(balancedPlans[0].args.includes('veryfast') && balancedPlans[1].args.includes('ultrafast'));
for (const plan of balancedPlans) {
  assert(plan.args.includes('yuv420p'), `${plan.label} must force yuv420p`);
  assert(plan.args.includes('pad=ceil(iw/2)*2:ceil(ih/2)*2'), `${plan.label} must pad odd dimensions`);
  assert(plan.args.includes('0:v:0'), `${plan.label} must map video explicitly`);
  assert(plan.args.includes('0:a?'), `${plan.label} must map audio explicitly`);
  assert(plan.args.includes('libx264') && plan.args.includes('aac'), `${plan.label} must export H.264/AAC`);
}
console.log('Balanced plans: two H.264/AAC plans (veryfast + ultrafast fallback) with safeguards verified');

// Balanced fallback after a failed first attempt.
let balancedCalls = 0;
const balancedMethod = await tryCommands(
  { exec: async () => (++balancedCalls === 1 ? 1 : 0) },
  balancedPlans,
  () => 'first attempt detail',
  () => {}
);
assert.equal(balancedMethod, balancedPlans[1].label);
assert.equal(balancedCalls, 2, 'second plan must run after the first fails');
console.log('Balanced fallback: second H.264 plan runs after a failed first attempt');

const chainCommands = [
  { label: 'copy', args: ['copy'] },
  { label: 'reencode', args: ['reencode'] },
  { label: 'mpeg4', args: ['mpeg4'] }
];
const chainCalls = [];
const chainMethod = await tryCommands(
  { exec: async (args) => { chainCalls.push(args[0]); return chainCalls.length < 3 ? 1 : 0; } },
  chainCommands,
  () => 'detail',
  () => {}
);
assert.equal(chainMethod, 'mpeg4');
assert.equal(chainCalls.length, 3, 'all three plans must be attempted in order');
await assert.rejects(
  tryCommands({ exec: async () => 1 }, chainCommands, () => 'detail', () => {}),
  (error) => {
    assert.equal(error.attempts.length, 3);
    assert.equal(error.fatal, false);
    return true;
  }
);
console.log('Fallback chain: third plan succeeds after two failures; total failure preserves all attempts');

const MiB = 1024 * 1024;
assert.equal(exceedsRetainedOutputLimit(900 * MiB, 200 * MiB), true, '900+200 MiB must exceed the 1 GiB limit');
assert.equal(exceedsRetainedOutputLimit(0, MAX_RETAINED_OUTPUT_BYTES), false, 'exactly at the limit is still allowed');
assert.equal(exceedsRetainedOutputLimit(MAX_RETAINED_OUTPUT_BYTES - 1, 1), false);
assert.equal(exceedsRetainedOutputLimit(MAX_RETAINED_OUTPUT_BYTES - 1, 2), true);
assert.equal(exceedsRetainedOutputLimit(Number.NaN, 100), false);
assert.equal(exceedsRetainedOutputLimit(0, 0), false);
assert.equal(exceedsRetainedOutputLimit(0, -5), false);
console.log('Retained-output guard: overflow, exact-boundary and invalid inputs verified');

assert.equal(
  getBatchStopNotice({ stopReason: 'output_memory_limit', remainingCount: 2 }),
  'Memory limit reached. Use Clear finished to release completed files, then continue the remaining 2 files.'
);
assert.equal(
  getBatchStopNotice({ stopReason: 'output_memory_limit', remainingCount: 0 }),
  'Memory limit reached. Use Clear finished before starting another batch.'
);
assert.equal(
  getBatchStopNotice({ stopReason: 'consecutive_failures', remainingCount: 0 }),
  `Conversion paused after ${MAX_CONSECUTIVE_FAILURES} consecutive failures. Review the technical details or remove problem files before continuing.`
);
assert.equal(
  getBatchStopNotice({ stopReason: 'fatal_error', remainingCount: 3, engineLoadFailed: true }),
  'The converter could not start in this browser. 3 files remain queued. Refresh the page and try again.'
);
assert.equal(
  getBatchStopNotice({ stopReason: 'fatal_error', remainingCount: 1 }),
  'The converter was reset after a fatal error. 1 file remains queued. Review the technical details before retrying.'
);
console.log('Batch stop notices: memory, consecutive, engine-load and generic fatal branches verified');

const limitError = new ConversionError('too big', { outputMemoryLimit: true });
assert.equal(limitError.outputMemoryLimit, true);
assert.equal(new ConversionError('x').outputMemoryLimit, false);
assert.equal(toConversionError(limitError).outputMemoryLimit, true, 'passthrough keeps the flag');
console.log('ConversionError: outputMemoryLimit flag defaults and passthrough verified');

assert.equal(normalizeErrorMessage(new Error('boom')), 'boom');
assert.equal(normalizeErrorMessage('plain failure'), 'plain failure');
assert.equal(normalizeErrorMessage(null), 'Unknown conversion error.');
assert.equal(normalizeErrorMessage(undefined), 'Unknown conversion error.');
assert.equal(normalizeErrorMessage(''), 'Unknown conversion error.');
assert.equal(normalizeErrorMessage('   '), 'Unknown conversion error.');
assert.equal(normalizeErrorMessage({}), 'Unknown conversion error.');
assert.equal(normalizeErrorMessage({ code: 42 }), '{"code":42}');
const circular = {};
circular.self = circular;
assert.equal(normalizeErrorMessage(circular), 'Unknown conversion error.');
assert.equal(hasFatalMemorySignature('RuntimeError: memory access out of bounds'), true);
assert.equal(hasFatalMemorySignature('Cannot enlarge memory arrays'), true);
assert.equal(hasFatalMemorySignature('moov atom not found'), false);
assert.equal(hasFatalMemorySignature(''), false);
assert.equal(toConversionError(new Error('Conversion cancelled by user'), { stage: 'conversion' }).cancelled, true);
const memoryError = toConversionError(new Error('Array buffer allocation failed'), { stage: 'input_read' });
assert.equal(memoryError.fatal, true);
assert.equal(memoryError.stage, 'input_read');
console.log('Error normalization: messages, memory signatures and cancel detection verified');

const sourceError = new ConversionError('moov atom not found', { stage: 'conversion' });
assert(buildFriendlyErrorSummary(sourceError, 'fastest').includes('Best compatibility mode'));
const balancedAdvice = buildFriendlyErrorSummary(sourceError, 'balanced');
assert(balancedAdvice.includes('native converter'));
assert(!balancedAdvice.includes('Best compatibility mode'), 'balanced mode must not recommend itself');
console.log('Friendly advice: source-media recommendation adapts to the selected mode');

assert.equal(formatBytes(0), '0 B');
assert.equal(formatBytes(-5), '0 B');
assert.equal(formatBytes(Number.NaN), '0 B');
assert.equal(formatBytes(1023), '1023 B');
assert.equal(formatBytes(1024), '1.0 KB');
assert.equal(formatBytes(1536), '1.5 KB');
assert.equal(formatBytes(1024 * 1024), '1.0 MB');
assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
assert.equal(formatBytes(1024 ** 4), '1024 GB', 'unit index clamps to GB');
assert(/^[0-9.]+ (B|KB|MB|GB)$/.test(formatBytes(0.5)), 'fractional bytes must produce a valid unit');
assert.equal(safeDownloadName('My Clip 01.MOV'), 'My-Clip-01.mp4');
assert.equal(safeDownloadName('clip.mov'), 'clip.mp4');
assert.equal(safeDownloadName('.mov'), 'video.mp4');
assert.equal(safeDownloadName('C:\\Videos\\clip.mov'), 'clip.mp4');
assert.equal(fileBaseName('archive.tar.mov'), 'archive.tar');
assert.equal(fileBaseName('noext'), 'noext');
console.log('Format and naming helpers: boundaries, clamping and sanitization verified');

assert.equal(getOverviewStatus('loading', false, 0, 0, 0, '').title, 'Starting the converter');
assert.equal(getOverviewStatus('error', false, 0, 0, 0, '').title, 'Converter not ready');
assert.equal(getOverviewStatus('ready', true, 2, 2, 0, 'clip.mov').title, 'Converting clip.mov');
assert.equal(getOverviewStatus('idle', false, 0, 0, 0, '').title, 'Add a .MOV file to begin');
assert.equal(getOverviewStatus('idle', false, 3, 2, 1, '').title, 'Ready to convert 2 files');
assert.equal(getOverviewStatus('idle', false, 2, 0, 2, '').title, 'Finished');
console.log('Overview status: loading, error, busy, empty, queued and finished branches verified');

// Stream-info parsing of `ffmpeg -i <output>` log lines (ffprobe is unavailable in the core).
const h264ProbeLog = [
  "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'output.mp4':",
  '  Duration: 00:00:01.00, start: 0.000000, bitrate: 157 kb/s',
  '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 160x120, 12 fps',
  '  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp',
  'At least one output file must be specified'
];
assert.equal(browserCompatibleStreamInfo(parseStreamInfo(h264ProbeLog)), true);
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: mjpeg (Baseline) (mp4v / 0x7634706D), yuvj422p(pc), 64x64',
  '  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp'
])), false, 'MJPEG stream copy must be rejected');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: prores (HQ) (apcn / 0x6E637061), yuv422p10le, 1920x1080'
])), false, 'ProRes stream copy must be rejected');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: h264 (High 10) (avc1 / 0x31637661), yuv420p10le, 160x120'
])), false, '10-bit H.264 must be rejected');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(tv), 160x120',
  '  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo'
])), false, 'HEVC must be rejected for cross-browser compatibility');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: hevc (Main 10) (hvc1 / 0x31637668), yuv420p10le(tv), 160x120'
])), false, '10-bit HEVC must be rejected');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: vp9 (Profile 0) (vp09 / 0x39307076), yuv420p(tv), 160x120'
])), false, 'VP9 must be rejected for cross-browser MP4 compatibility');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: av1 (Main) (av01 / 0x31307661), yuv420p(tv), 160x120'
])), false, 'AV1 must be rejected for cross-browser MP4 compatibility');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p, 160x120',
  '  Stream #0:1[0x2](und): Audio: pcm_s16le, 44100 Hz, stereo'
])), false, 'PCM audio must be rejected');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p, 160x120',
  '  Stream #0:1[0x2](und): Audio: mp3, 44100 Hz, stereo'
])), false, 'MP3 audio must be rejected for cross-browser MP4 compatibility');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p, 160x120',
  '  Stream #0:2[0x3](und): Subtitle: mov_text'
])), false, 'unexpected stream kinds must be rejected');
assert.equal(browserCompatibleStreamInfo(parseStreamInfo([
  '  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo'
])), false, 'output without video must be rejected');
assert.equal(parseStreamInfo([]), null);
assert.equal(browserCompatibleStreamInfo(null), false);
assert.equal(browserCompatibleStreamInfo(parseStreamInfo(['ffmpeg version 5.1.4', 'Aborted()'])), false);
console.log('Stream-info parsing: codec allowlist, bit-depth profiles and fail-closed edges verified');

// Verify hook in the command chain.
const verifyChain = [
  { label: 'copy', args: ['copy'], verify: async () => false },
  { label: 'reencode', args: ['reencode'] }
];
assert.equal(
  await tryCommands({ exec: async () => 0 }, verifyChain, () => '', () => {}),
  'reencode',
  'failed verification must fall through to the next plan'
);
await assert.rejects(
  tryCommands(
    { exec: async () => 0 },
    [{ label: 'copy', args: [], verify: async () => false }],
    () => '',
    () => {}
  ),
  (error) => {
    assert.equal(error.attempts.length, 1);
    assert(error.message.includes('not browser-playable'), 'attempt history keeps the verify reason');
    assert.equal(error.fatal, false);
    return true;
  }
);
assert.equal(
  await tryCommands(
    { exec: async () => 0 },
    [
      { label: 'copy', args: [], verify: async () => { throw new Error('probe failed'); } },
      { label: 'reencode', args: [] }
    ],
    () => '',
    () => {}
  ),
  'reencode',
  'a throwing verify hook counts as failed verification'
);
assert.equal(
  await tryCommands(
    { exec: async () => 0 },
    [
      { label: 'copy', args: [], verify: async () => true },
      { label: 'reencode', args: [] }
    ],
    () => '',
    () => {}
  ),
  'copy',
  'passed verification accepts the plan immediately'
);
console.log('Verify hook: fallthrough, attempt history, throwing hook and immediate accept verified');
