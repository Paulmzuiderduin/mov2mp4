import assert from 'node:assert/strict';
import {
  ConversionError,
  buildConversionPlans,
  buildFriendlyErrorSummary,
  classifyConversionError,
  classifyConversionFailure,
  toConversionError,
  tryCommands
} from '../src/utils/ffmpeg.js';
import {
  MAX_CONSECUTIVE_FAILURES,
  MAX_FILE_SIZE_BYTES,
  MAX_RETAINED_OUTPUT_BYTES,
  getBatchStopReason,
  getFileRejectionReason,
  getRetainedOutputBytes
} from '../src/utils/conversionPolicy.js';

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
for (const plan of fastestPlans.slice(1)) {
  assert(plan.args.includes('yuv420p'), `${plan.label} must force yuv420p`);
  assert(plan.args.includes('pad=ceil(iw/2)*2:ceil(ih/2)*2'), `${plan.label} must pad odd dimensions`);
  assert(plan.args.includes('0:v:0'), `${plan.label} must map video explicitly`);
  assert(plan.args.includes('0:a?'), `${plan.label} must map audio explicitly`);
}
console.log('Fastest plans: pixel format, geometry and stream mapping safeguards verified');
