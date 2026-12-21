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
