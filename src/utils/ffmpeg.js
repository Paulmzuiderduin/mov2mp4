import { FFmpeg } from '@ffmpeg/ffmpeg';

export const CORE_BASE = '/ffmpeg';
export const ACCEPT_PATTERN = /\.mov$/i;
export const LARGE_FILE_THRESHOLD_BYTES = 300 * 1024 * 1024;

export class ConversionError extends Error {
  constructor(message, {
    stage = 'conversion',
    fatal = false,
    cancelled = false,
    outputMemoryLimit = false,
    attempts = [],
    cause = null
  } = {}) {
    super(message);
    this.name = 'ConversionError';
    this.stage = stage;
    this.fatal = fatal;
    this.cancelled = cancelled;
    this.outputMemoryLimit = outputMemoryLimit;
    this.attempts = attempts;
    if (cause) this.cause = cause;
  }
}

export async function createFFmpeg(progressHandler, onCreated = () => {}) {
  const ffmpeg = new FFmpeg();
  onCreated(ffmpeg);
  ffmpeg.on('progress', progressHandler);
  await ffmpeg.load({
    coreURL: `${CORE_BASE}/ffmpeg-core.js`,
    wasmURL: `${CORE_BASE}/ffmpeg-core.wasm`
  });
  return ffmpeg;
}

export function normalizeErrorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error.trim() ? error : 'Unknown conversion error.';
  if (error === null || error === undefined) return 'Unknown conversion error.';
  try {
    const serialized = JSON.stringify(error);
    if (serialized && serialized !== '{}') return serialized;
  } catch (serializeError) {
    // Ignore serialization failures.
  }
  return 'Unknown conversion error.';
}

export function hasFatalMemorySignature(message) {
  const lower = String(message || '').toLowerCase();
  return [
    'out of memory',
    'not enough memory',
    'cannot enlarge memory',
    'memory access out of bounds',
    'memory allocation failed',
    'failed to allocate memory',
    'array buffer allocation failed'
  ].some((signature) => lower.includes(signature));
}

export function toConversionError(error, {
  stage = 'conversion',
  fatal = false,
  cancelled = false,
  attempts = []
} = {}) {
  if (error instanceof ConversionError) return error;
  const message = normalizeErrorMessage(error);
  return new ConversionError(message, {
    stage,
    fatal: fatal || hasFatalMemorySignature(message),
    cancelled: cancelled || lowerIncludes(message, 'conversion cancelled'),
    attempts,
    cause: error
  });
}

function lowerIncludes(message, search) {
  return String(message || '').toLowerCase().includes(search);
}

// These values are deliberately coarse: useful in analytics without exposing a filename or FFmpeg log.
export function classifyConversionFailure(message) {
  const lower = String(message || '').toLowerCase();

  if (lower.includes('conversion cancelled')) return 'conversion_cancelled';

  if (
    lower.includes('failed to import ffmpeg-core') ||
    lower.includes('failed to load converter engine') ||
    lower.includes('sharedarraybuffer') ||
    lower.includes('engine is still loading') ||
    lower.includes('ffmpeg is not loaded')
  ) {
    return 'converter_engine_load_failed';
  }

  if (hasFatalMemorySignature(lower)) return 'browser_memory_limit';

  if (
    lower.includes('invalid data found') ||
    lower.includes('moov atom not found') ||
    lower.includes('could not find codec parameters') ||
    lower.includes('could not find tag for codec') ||
    lower.includes('unknown decoder') ||
    lower.includes('unsupported codec') ||
    lower.includes('not currently supported') ||
    lower.includes('decoder') ||
    lower.includes('error initializing output stream')
  ) {
    return 'unsupported_or_invalid_source_media';
  }

  if (
    lower.includes('terminated') ||
    lower.includes('worker') ||
    lower.includes('not loaded')
  ) {
    return 'converter_engine_crashed';
  }

  if (lower.includes('produced no output') || lower.includes('no output produced') || lower.includes('no output.')) {
    return 'output_file_not_created';
  }

  return 'conversion_failed_unknown_reason';
}

export function classifyConversionError(error) {
  const category = classifyConversionFailure(normalizeErrorMessage(error));
  if (!(error instanceof ConversionError)) return category;
  if (error.stage === 'engine_load') {
    return category === 'browser_memory_limit' ? category : 'converter_engine_load_failed';
  }
  if (error.fatal && ['conversion', 'input_write', 'output_read'].includes(error.stage)) {
    return ['browser_memory_limit', 'converter_engine_load_failed', 'converter_engine_crashed'].includes(category)
      ? category
      : 'converter_engine_crashed';
  }
  return category;
}

export function buildFriendlyErrorSummary(message, speedMode) {
  const lower = normalizeErrorMessage(message).toLowerCase();
  if (lower.includes('still loading')) {
    return 'The converter is still starting. Wait a moment and try again.';
  }

  const category = classifyConversionError(message);
  if (category === 'converter_engine_load_failed') {
    return 'The converter could not start in this browser. Refresh the page and try again.';
  }
  if (category === 'converter_engine_crashed') {
    return 'The converter stopped unexpectedly and has been reset. Review the file and try again.';
  }
  if (category === 'browser_memory_limit') {
    return 'This file or batch is too heavy for the browser. Clear finished files, try a smaller batch, or use a native converter.';
  }
  if (category === 'unsupported_or_invalid_source_media') {
    return speedMode === 'balanced'
      ? 'This MOV is damaged or uses an unsupported codec. Try another export of the video or a native converter.'
      : 'This MOV is damaged or uses an unsupported codec. Try another export of the video or Best compatibility mode.';
  }
  if (category === 'output_file_not_created') {
    return 'This file could not be turned into a usable MP4 in the browser.';
  }
  if (speedMode === 'fastest') {
    return 'This file could not be converted with the current settings. Try Best compatibility mode for a slower but more compatible export.';
  }
  return 'This file could not be converted in the browser. Try a shorter clip or another browser.';
}

// The pinned @ffmpeg/core build has --disable-programs, so ffprobe is unavailable.
// Instead we run `ffmpeg -i <output>` (no output file): ffmpeg prints the input
// stream info to the log and exits non-zero. These helpers parse those log lines.
// Codec names are identified by ffmpeg from the bitstream, not only the container tag.
export function parseStreamInfo(logLines) {
  const streams = [];
  for (const line of logLines) {
    const video = /Video:\s*([a-zA-Z0-9_]+)(?:\s*\(([^)]*)\))?/.exec(line);
    if (video) {
      streams.push({ kind: 'video', codec: video[1].toLowerCase(), profile: video[2] || '' });
      continue;
    }
    const audio = /Audio:\s*([a-zA-Z0-9_]+)(?:\s*\(([^)]*)\))?/.exec(line);
    if (audio) {
      streams.push({ kind: 'audio', codec: audio[1].toLowerCase(), profile: audio[2] || '' });
      continue;
    }
    if (/Stream #\d+:\d+/.test(line)) {
      // A stream line that is neither video nor audio (subtitle, data, ...).
      streams.push({ kind: 'other', codec: '', profile: '' });
    }
  }
  return streams.length ? { streams } : null;
}

// Keep the cross-browser target conservative: H.264 video and AAC audio.
// HEVC/VP9/AV1 and MP3 support varies too much between browsers and MP4 containers.
const BROWSER_VIDEO_CODECS = new Set(['h264']);
const BROWSER_AUDIO_CODECS = new Set(['aac']);
// 10-bit and 4:2:2/4:4:4 profiles (High 10, Main 10, High 4:2:2, ...) decode in few browsers.
const HIGH_BIT_DEPTH_PROFILE = /\b10\b|4:2:2|4:4:4/i;

export function browserCompatibleStreamInfo(info) {
  if (!info || !Array.isArray(info.streams) || !info.streams.length) return false;
  const videos = info.streams.filter((stream) => stream.kind === 'video');
  if (!videos.length) return false;
  for (const stream of info.streams) {
    if (stream.kind === 'video') {
      if (!BROWSER_VIDEO_CODECS.has(stream.codec)) return false;
      if (stream.profile && HIGH_BIT_DEPTH_PROFILE.test(stream.profile)) return false;
    } else if (stream.kind === 'audio') {
      if (!BROWSER_AUDIO_CODECS.has(stream.codec)) return false;
    } else {
      return false;
    }
  }
  return true;
}

export async function tryCommands(ffmpeg, commands, getLogTail, onAttempt = () => {}, isCancelled = () => false) {
  const attempts = [];
  const cancellationError = () => new ConversionError('Conversion cancelled', { cancelled: true });
  const combinedMessage = () => attempts.length
    ? attempts.map((attempt) => attempt.message).join('\n')
    : 'Conversion failed.';

  for (const command of commands) {
    if (isCancelled()) throw cancellationError();
    onAttempt(command.label);

    let code;
    try {
      code = await ffmpeg.exec(command.args);
    } catch (error) {
      if (isCancelled()) throw cancellationError();
      const message = `${command.label} failed. ${normalizeErrorMessage(error)}`;
      attempts.push({ label: command.label, message });
      throw new ConversionError(combinedMessage(), {
        fatal: true,
        attempts: [...attempts],
        cause: error
      });
    }

    if (code === 0) {
      // A plan can carry a verify hook (used for stream copy): the command may
      // succeed while producing output no browser can play. A failed verification
      // is recorded in the attempt history and the chain continues.
      if (typeof command.verify === 'function') {
        let verified = false;
        try {
          verified = await command.verify();
        } catch (verifyError) {
          verified = false;
        }
        if (!verified) {
          attempts.push({
            label: command.label,
            code,
            message: `${command.label} succeeded, but the output streams are not browser-playable; trying the next plan.`
          });
          continue;
        }
      }
      return command.label;
    }

    const tail = getLogTail();
    const message = tail
      ? `${command.label} failed (code ${code}). ${tail}`
      : `${command.label} failed (code ${code}).`;
    attempts.push({ label: command.label, code, message });

    if (hasFatalMemorySignature(message)) {
      throw new ConversionError(combinedMessage(), { fatal: true, attempts: [...attempts] });
    }
  }

  throw new ConversionError(combinedMessage(), { attempts });
}

export function buildConversionPlans(inputName, outputName, speedMode, { verifyOutput = null } = {}) {
  const directCopy = {
    label: 'Direct stream copy (no re-encode)',
    args: [
      '-i',
      inputName,
      '-map',
      '0:v:0',
      '-map',
      '0:a?',
      '-sn',
      '-dn',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      outputName
    ],
    // Stream copy can succeed with codecs no browser can play (ProRes, MJPEG,
    // 10-bit H.264/HEVC, ...). Verify the output and fall through when needed.
    ...(verifyOutput ? { verify: verifyOutput } : {})
  };

  if (speedMode === 'fastest') {
    return [
      directCopy,
      {
        label: 'Fast re-encode (H.264/AAC ultrafast)',
        args: [
          '-i',
          inputName,
          '-map',
          '0:v:0',
          '-map',
          '0:a?',
          '-sn',
          '-dn',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-vf',
          'pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-preset',
          'ultrafast',
          '-crf',
          '30',
          '-c:a',
          'aac',
          '-b:a',
          '96k',
          '-movflags',
          '+faststart',
          outputName
        ]
      },
      {
        label: 'Fast fallback (H.264/AAC veryfast)',
        args: [
          '-i',
          inputName,
          '-map',
          '0:v:0',
          '-map',
          '0:a?',
          '-sn',
          '-dn',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-vf',
          'pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outputName
        ]
      }
    ];
  }

  return [
    {
      label: 'Compatibility export (H.264/AAC)',
      args: ['-i', inputName, '-map', '0:v:0', '-map', '0:a?', '-sn', '-dn',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-preset', 'veryfast', '-crf', '22', '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart', outputName]
    },
    {
      label: 'Compatibility fallback (H.264/AAC ultrafast)',
      args: ['-i', inputName, '-map', '0:v:0', '-map', '0:a?', '-sn', '-dn',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-preset', 'ultrafast', '-crf', '28', '-c:a', 'aac', '-b:a', '96k',
        '-movflags', '+faststart', outputName]
    }
  ];
}

export function getOverviewStatus(engineStatus, isBusy, queueLength, queuedCount, doneCount, activeFileName) {
  if (engineStatus === 'loading') {
    return {
      title: 'Starting the converter',
      detail: 'This takes a few seconds the first time you use it.'
    };
  }

  if (engineStatus === 'error') {
    return {
      title: 'Converter not ready',
      detail: 'Refresh the page and try again. If it still fails, try another browser.'
    };
  }

  if (isBusy) {
    return {
      title: activeFileName ? `Converting ${activeFileName}` : 'Converting your file',
      detail: 'Keep this tab open until the MP4 download button appears.'
    };
  }

  if (queueLength === 0) {
    return {
      title: 'Add a .MOV file to begin',
      detail: 'Your video stays on your device. Nothing is uploaded.'
    };
  }

  if (queuedCount > 0) {
    return {
      title: `Ready to convert ${queuedCount} file${queuedCount === 1 ? '' : 's'}`,
      detail: doneCount > 0 ? `${doneCount} file${doneCount === 1 ? '' : 's'} already finished.` : 'Choose Convert to MP4 when you are ready.'
    };
  }

  return {
    title: 'Finished',
    detail: `${doneCount} file${doneCount === 1 ? '' : 's'} ready to download.`
  };
}
