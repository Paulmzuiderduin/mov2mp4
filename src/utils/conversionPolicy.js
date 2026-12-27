export const MAX_FILE_SIZE_BYTES = 512 * 1024 * 1024;
export const MAX_RETAINED_OUTPUT_BYTES = 1024 * 1024 * 1024;
export const MAX_CONSECUTIVE_FAILURES = 3;
export const MAX_ZIP_SIZE_BYTES = 512 * 1024 * 1024;

// The ffmpeg core has 2 GiB of shared wasm memory. Limiting one input to 512 MiB
// leaves room for the output, codec workspaces and browser overhead. Larger
// videos need a native or server-side converter rather than a crashing tab.
export function getFileRejectionReason(file, acceptPattern) {
  if (!acceptPattern.test(file.name)) return 'unsupported_file_extension';
  if (!Number.isFinite(file.size) || file.size <= 0) return 'empty_file';
  if (file.size > MAX_FILE_SIZE_BYTES) return 'file_too_large';
  return '';
}

export function getRetainedOutputBytes(items) {
  return items.reduce((total, item) => {
    if (item.status !== 'done' || !Number.isFinite(item.outputBytes)) return total;
    return total + item.outputBytes;
  }, 0);
}

export function getBatchStopReason({
  fatal = false,
  consecutiveFailures = 0,
  retainedOutputBytes = 0
} = {}) {
  if (fatal) return 'fatal_error';
  if (retainedOutputBytes >= MAX_RETAINED_OUTPUT_BYTES) return 'output_memory_limit';
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return 'consecutive_failures';
  return '';
}

// Checked after readFile but before the output is retained as a Blob/object URL,
// so a batch never grows past the retained-output limit.
export function exceedsRetainedOutputLimit(retainedBytes, newBytes) {
  if (!Number.isFinite(retainedBytes) || !Number.isFinite(newBytes) || newBytes <= 0) return false;
  return retainedBytes + newBytes > MAX_RETAINED_OUTPUT_BYTES;
}

export function getBatchStopNotice({
  stopReason,
  remainingCount = 0,
  engineLoadFailed = false
} = {}) {
  const files = (count) => `${count} file${count === 1 ? '' : 's'}`;
  const remaining = remainingCount > 0
    ? ` ${files(remainingCount)} ${remainingCount === 1 ? 'remains' : 'remain'} queued.`
    : '';

  if (stopReason === 'output_memory_limit') {
    return remainingCount > 0
      ? `Memory limit reached. Use Clear finished to release completed files, then continue the remaining ${files(remainingCount)}.`
      : 'Memory limit reached. Use Clear finished before starting another batch.';
  }
  if (stopReason === 'consecutive_failures') {
    return `Conversion paused after ${MAX_CONSECUTIVE_FAILURES} consecutive failures. Review the technical details or remove problem files before continuing.`;
  }
  if (engineLoadFailed) {
    return `The converter could not start in this browser.${remaining} Refresh the page and try again.`;
  }
  return `The converter was reset after a fatal error.${remaining} Review the technical details before retrying.`;
}
