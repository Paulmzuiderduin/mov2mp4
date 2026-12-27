import { useState, useRef, useEffect } from 'react';
import { fetchFile } from '@ffmpeg/util';
import {
  createFFmpeg,
  buildConversionPlans,
  tryCommands,
  normalizeErrorMessage,
  buildFriendlyErrorSummary,
  classifyConversionError,
  parseStreamInfo,
  browserCompatibleStreamInfo,
  ConversionError,
  toConversionError
} from '../utils/ffmpeg';
import { makeId, safeDownloadName, formatBytes } from '../utils/video';
import { trackEvent } from '../utils/analytics';
import {
  MAX_FILE_SIZE_BYTES,
  MAX_RETAINED_OUTPUT_BYTES,
  getFileRejectionReason,
  getRetainedOutputBytes,
  getBatchStopReason,
  getBatchStopNotice,
  exceedsRetainedOutputLimit
} from '../utils/conversionPolicy';

export function useFFmpegQueue() {
  const ffmpegRef = useRef(null);
  const cancelledRef = useRef(false);
  const busyRef = useRef(false);
  const activeBatchIdRef = useRef(null);
  const [stage, setStage] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [isBusy, setIsBusy] = useState(false);
  useEffect(() => {
    if (!isBusy) return;
    const start = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [isBusy]);

  const ffmpegLogRef = useRef([]);
  const activeItemIdRef = useRef(null);
  const [queue, setQueue] = useState([]);
  const [engineStatus, setEngineStatus] = useState('idle');
  const [engineMessage, setEngineMessage] = useState('');
  const [notice, setNotice] = useState('');
  const [activeFileName, setActiveFileName] = useState('');

  const queueRef = useRef(queue);
  const updateQueue = (updater) => {
    const next = updater(queueRef.current);
    queueRef.current = next;
    setQueue(next);
  };
  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      ffmpegRef.current?.terminate();
      ffmpegRef.current = null;
      queueRef.current.forEach((item) => {
        if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
      });
    };
  }, []);

  const resetEngine = (status = 'idle', message = '') => {
    const engine = ffmpegRef.current;
    ffmpegRef.current = null;
    engine?.terminate();
    setEngineStatus(status);
    setEngineMessage(message);
  };

  const ensureEngine = async () => {
    if (ffmpegRef.current) return ffmpegRef.current;
    if (engineStatus === 'loading') {
      throw new ConversionError('Engine is still loading.', { stage: 'engine_load', fatal: true });
    }

    setStage('Loading converter');
    setEngineStatus('loading');
    setEngineMessage('Loading the converter for the first time...');

    try {
      const ffmpeg = await createFFmpeg(({ progress }) => {
        const id = activeItemIdRef.current;
        if (!id) return;
        const nextProgress = Math.max(0, Math.min(99, Math.round(progress * 100)));
        updateQueue((prev) =>
          prev.map((item) =>
            item.id === id ? { ...item, progress: Math.max(item.progress, nextProgress) } : item
          )
        );
      }, (engine) => { ffmpegRef.current = engine; });
      if (cancelledRef.current) {
        throw new ConversionError('Conversion cancelled', { stage: 'engine_load', cancelled: true });
      }

      ffmpeg.on('log', ({ message, type }) => {
        if (!message || (type !== 'stderr' && type !== 'stdout')) return;
        ffmpegLogRef.current.push(message.trim());
        if (ffmpegLogRef.current.length > 60) ffmpegLogRef.current = ffmpegLogRef.current.slice(-60);
      });

      ffmpegRef.current = ffmpeg;
      setEngineStatus('ready');
      setEngineMessage('Converter ready.');
      return ffmpeg;
    } catch (error) {
      const conversionError = toConversionError(error, {
        stage: 'engine_load',
        fatal: !cancelledRef.current,
        cancelled: cancelledRef.current
      });
      resetEngine(cancelledRef.current ? 'idle' : 'error',
        cancelledRef.current ? '' : 'Could not load the converter in this browser.');
      throw conversionError;
    }
  };

  const addFiles = (fileList, ACCEPT_PATTERN) => {
    if (busyRef.current) return;
    const picked = Array.from(fileList || []);
    if (!picked.length) return;

    const rejectionCounts = {};
    const accepted = [];
    picked.forEach((file) => {
      const reason = getFileRejectionReason(file, ACCEPT_PATTERN);
      if (reason) {
        rejectionCounts[reason] = (rejectionCounts[reason] || 0) + 1;
      } else {
        accepted.push(file);
      }
    });

    Object.entries(rejectionCounts).forEach(([reason, rejectedCount]) => {
      trackEvent('file_rejected', {
        reason,
        rejected_count: rejectedCount,
        ...(reason === 'file_too_large' ? { max_file_mb: Math.round(MAX_FILE_SIZE_BYTES / (1024 * 1024)) } : {})
      });
    });

    const existing = new Set(queueRef.current.map((item) => `${item.file.name}:${item.file.size}`));
    const additions = accepted
      .filter((file) => {
        const key = `${file.name}:${file.size}`;
        if (existing.has(key)) return false;
        existing.add(key);
        return true;
      })
      .map((file) => ({
        id: makeId(),
        file,
        status: 'queued',
        progress: 0,
        error: '',
        errorDetails: '',
        downloadUrl: '',
        outputName: safeDownloadName(file.name),
        outputBytes: 0,
        attemptCount: 0,
        methodUsed: ''
      }));

    const duplicateCount = accepted.length - additions.length;
    const rejectedCount = Object.values(rejectionCounts).reduce((total, count) => total + count, 0);
    const messages = [];
    if (additions.length > 0) messages.push(`${additions.length} file${additions.length === 1 ? '' : 's'} added.`);
    if (rejectionCounts.unsupported_file_extension) {
      messages.push(`${rejectionCounts.unsupported_file_extension} skipped because only .MOV files are supported.`);
    }
    if (rejectionCounts.empty_file) {
      messages.push(`${rejectionCounts.empty_file} skipped because the file is empty.`);
    }
    if (rejectionCounts.file_too_large) {
      messages.push(`${rejectionCounts.file_too_large} skipped because the browser limit is ${formatBytes(MAX_FILE_SIZE_BYTES)} per file.`);
    }
    if (duplicateCount > 0) messages.push(`${duplicateCount} already in the list.`);
    setNotice(messages.join(' '));

    if (additions.length > 0) {
      trackEvent('files_added', {
        file_count: additions.length,
        total_input_mb: Math.round(additions.reduce((total, item) => total + item.file.size, 0) / (1024 * 1024)),
        invalid_count: rejectionCounts.unsupported_file_extension || 0,
        rejected_count: rejectedCount,
        duplicate_count: duplicateCount
      });
      updateQueue((prev) => prev.concat(additions));
    }
  };

  const runConversionForItem = async (item, currentSpeedMode, context) => {
    const ffmpeg = await ensureEngine();
    const startedAt = Date.now();
    ffmpegLogRef.current = [];
    const inputName = `input-${item.id}.mov`;
    const outputName = `output-${item.id}.mp4`;
    let commandAttempts = 0;
    let pendingDownloadUrl = '';

    const logTail = () => {
      const lines = ffmpegLogRef.current.filter(Boolean);
      if (!lines.length) return '';
      return `Last ffmpeg logs: ${lines.slice(-10).join(' | ')}`;
    };

    // Verify a stream-copied output before accepting it: the pinned core build has
    // no ffprobe (--disable-programs), so `ffmpeg -i <output>` prints the stream
    // info to the log instead (it exits non-zero because no output file is given).
    const plans = buildConversionPlans(inputName, outputName, currentSpeedMode, {
      verifyOutput: async () => {
        ffmpegLogRef.current = [];
        try {
          await ffmpeg.exec(['-i', outputName]);
        } catch (error) {
          return false;
        }
        return browserCompatibleStreamInfo(parseStreamInfo(ffmpegLogRef.current));
      }
    });

    try {
      setStage('Reading video');
      let inputData;
      try {
        inputData = await fetchFile(item.file);
      } catch (error) {
        throw toConversionError(error, { stage: 'input_read' });
      }
      // fetchFile uses an internal FileReader that cannot be aborted; stop before
      // writing to an engine that cancelConversion may already have terminated.
      if (cancelledRef.current) {
        throw new ConversionError('Conversion cancelled', { cancelled: true });
      }
      try {
        await ffmpeg.writeFile(inputName, inputData);
      } catch (error) {
        throw toConversionError(error, { stage: 'input_write', fatal: true });
      }

      const methodUsed = await tryCommands(ffmpeg, plans, logTail, (label) => {
        commandAttempts += 1;
        setStage(label.includes('copy') ? 'Copying video' : 'Converting video');
        ffmpegLogRef.current = [];
        updateQueue((prev) => prev.map((entry) =>
          entry.id === item.id ? { ...entry, progress: 0 } : entry
        ));
      }, () => cancelledRef.current);

      setStage('Preparing download');
      let data;
      try {
        data = await ffmpeg.readFile(outputName);
      } catch (error) {
        throw toConversionError(error, { stage: 'output_read', fatal: true });
      }
      if (cancelledRef.current) throw new ConversionError('Conversion cancelled', { cancelled: true });
      if (!(data instanceof Uint8Array) || data.byteLength === 0) {
        throw new ConversionError(logTail() ? `No output produced. ${logTail()}` : 'No output produced.', {
          stage: 'output_read'
        });
      }

      // Refuse to retain the output before creating the Blob/object URL, so the
      // batch never grows past the retained-output limit.
      if (exceedsRetainedOutputLimit(context.retainedOutputBytes, data.byteLength)) {
        throw new ConversionError('Output exceeds the batch memory limit and was not retained.', {
          stage: 'output_read',
          outputMemoryLimit: true
        });
      }

      let blob;
      try {
        blob = new Blob([data], { type: 'video/mp4' });
        pendingDownloadUrl = URL.createObjectURL(blob);
      } catch (error) {
        throw toConversionError(error, { stage: 'download_prepare', fatal: true });
      }

      const durationSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      trackEvent('conversion_succeeded', {
        batch_id: context.batchId,
        attempt_id: context.attemptId,
        attempt_number: context.attemptNumber,
        attempt_count: commandAttempts,
        mode: currentSpeedMode,
        method: methodUsed,
        input_mb: Math.round(item.file.size / (1024 * 1024)),
        output_mb: Math.round(blob.size / (1024 * 1024)),
        duration_seconds: durationSeconds
      });

      updateQueue((prev) =>
        prev.map((entry) =>
          entry.id === item.id
            ? {
                ...entry,
                status: 'done',
                progress: 100,
                downloadUrl: pendingDownloadUrl,
                outputBytes: blob.size,
                attemptCount: context.attemptNumber,
                methodUsed
              }
            : entry
        )
      );
      pendingDownloadUrl = '';
      setNotice(`${item.file.name} finished in ~${durationSeconds}s.`);
      return { outputBytes: blob.size, methodUsed, durationSeconds };
    } catch (error) {
      const conversionError = toConversionError(error, { stage: 'conversion', fatal: true });
      if (pendingDownloadUrl) URL.revokeObjectURL(pendingDownloadUrl);
      if (conversionError.fatal && ffmpegRef.current === ffmpeg) {
        ffmpeg.terminate();
        ffmpegRef.current = null;
        setEngineStatus('idle');
        setEngineMessage('Converter reset after a fatal error.');
      }
      throw conversionError;
    } finally {
      if (ffmpeg.loaded) {
        try { await ffmpeg.deleteFile(inputName); } catch (e) {}
        try { await ffmpeg.deleteFile(outputName); } catch (e) {}
      }
    }
  };

  const startConversion = async (currentSpeedMode) => {
    const pendingIds = queueRef.current
      .filter((item) => item.status === 'queued' || item.status === 'error')
      .map((item) => item.id);

    if (!pendingIds.length || busyRef.current) return;

    let retainedOutputBytes = getRetainedOutputBytes(queueRef.current);
    if (retainedOutputBytes >= MAX_RETAINED_OUTPUT_BYTES) {
      trackEvent('conversion_paused', {
        reason: 'output_memory_limit',
        attempted_count: 0,
        remaining_count: pendingIds.length,
        retained_output_mb: Math.round(retainedOutputBytes / (1024 * 1024))
      });
      setNotice('Memory limit reached. Use Clear finished to release completed files before starting another batch.');
      return;
    }

    busyRef.current = true;
    cancelledRef.current = false;
    setElapsed(0);
    const batchId = makeId();
    activeBatchIdRef.current = batchId;

    trackEvent('conversion_started', {
      batch_id: batchId,
      file_count: pendingIds.length,
      mode: currentSpeedMode
    });

    setIsBusy(true);
    setNotice('');
    let attemptedCount = 0;
    let consecutiveFailures = 0;
    let stopReason = '';
    let engineLoadFailed = false;

    try {
      for (const id of pendingIds) {
        if (cancelledRef.current) break;
        const item = queueRef.current.find((entry) => entry.id === id);
        if (!item) continue;

        const attemptId = makeId();
        const attemptNumber = (item.attemptCount || 0) + 1;
        attemptedCount += 1;
        activeItemIdRef.current = id;
        setActiveFileName(item.file.name);
        updateQueue((prev) =>
          prev.map((entry) =>
            entry.id === id
              ? { ...entry, status: 'converting', progress: 0, error: '', errorDetails: '', attemptCount: attemptNumber }
              : entry
          )
        );

        try {
          const result = await runConversionForItem(item, currentSpeedMode, {
            batchId,
            attemptId,
            attemptNumber,
            retainedOutputBytes
          });
          consecutiveFailures = 0;
          retainedOutputBytes += result.outputBytes;
        } catch (error) {
          const conversionError = toConversionError(error, { stage: 'conversion', fatal: true });
          if (cancelledRef.current || conversionError.cancelled) {
            updateQueue((prev) => prev.map((entry) =>
              entry.id === id ? { ...entry, status: 'queued', progress: 0 } : entry
            ));
            break;
          }

          const details = normalizeErrorMessage(conversionError);
          if (conversionError.stage === 'engine_load' && !ffmpegRef.current) {
            engineLoadFailed = true;
          }

          if (conversionError.outputMemoryLimit) {
            updateQueue((prev) => prev.map((entry) =>
              entry.id === id
                ? {
                    ...entry,
                    status: 'error',
                    error: 'Memory limit reached. Use Clear finished to release completed files, then retry this file.',
                    errorDetails: details,
                    progress: 0,
                    attemptCount: attemptNumber
                  }
                : entry
            ));
            stopReason = 'output_memory_limit';
            break;
          }

          const fatal = conversionError.fatal === true;
          consecutiveFailures += 1;
          trackEvent('conversion_failed', {
            batch_id: batchId,
            attempt_id: attemptId,
            attempt_number: attemptNumber,
            attempt_count: conversionError.attempts?.length || 1,
            mode: currentSpeedMode,
            input_mb: Math.round(item.file.size / (1024 * 1024)),
            source_extension: 'mov',
            source_mime_type: item.file.type || 'unknown',
            failure_category: classifyConversionError(conversionError),
            failure_stage: conversionError.stage,
            fatal: fatal ? 1 : 0
          });
          updateQueue((prev) =>
            prev.map((entry) =>
              entry.id === id
                ? {
                    ...entry,
                    status: 'error',
                    error: buildFriendlyErrorSummary(conversionError, currentSpeedMode),
                    errorDetails: details,
                    progress: 0,
                    attemptCount: attemptNumber
                  }
                : entry
            )
          );
          stopReason = getBatchStopReason({ fatal, consecutiveFailures, retainedOutputBytes });
          if (stopReason) break;
        }

        if (!stopReason) {
          stopReason = getBatchStopReason({ consecutiveFailures, retainedOutputBytes });
        }
        if (stopReason) break;
      }
    } finally {
      const remainingCount = queueRef.current.filter(
        (entry) => entry.status === 'queued' || entry.status === 'error'
      ).length;
      if (stopReason) {
        // Preserve an engine-load failure as 'error'; only reset a still-live engine.
        if (ffmpegRef.current) {
          resetEngine('idle', 'Converter reset. Review the queue before retrying.');
        }
        if (remainingCount > 0) {
          trackEvent('conversion_paused', {
            batch_id: batchId,
            reason: stopReason,
            attempted_count: attemptedCount,
            remaining_count: remainingCount,
            retained_output_mb: Math.round(retainedOutputBytes / (1024 * 1024))
          });
        }
        setNotice(getBatchStopNotice({ stopReason, remainingCount, engineLoadFailed }));
      }
      activeItemIdRef.current = null;
      activeBatchIdRef.current = null;
      setActiveFileName('');
      setIsBusy(false);
      busyRef.current = false;
      setStage('');
    }
  };

  const removeItem = (id) => {
    if (busyRef.current) return;
    const item = queueRef.current.find((entry) => entry.id === id);
    if (item?.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
    updateQueue((prev) => prev.filter((entry) => entry.id !== id));
  };

  const clearFinished = () => {
    if (busyRef.current) return;
    const finished = queueRef.current.filter((item) => item.status === 'done');
    if (!finished.length) return;
    finished.forEach((item) => {
      if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
    });
    updateQueue((prev) => prev.filter((item) => item.status !== 'done'));
    resetEngine('idle', '');
    setNotice('Finished files cleared and converter memory released. Remaining files are kept.');
    trackEvent('finished_cleared', {
      file_count: finished.length,
      output_mb: Math.round(finished.reduce((total, item) => total + (item.outputBytes || 0), 0) / (1024 * 1024))
    });
  };

  const clearQueue = () => {
    if (busyRef.current) return;
    queueRef.current.forEach((item) => {
      if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
    });
    updateQueue(() => []);
    resetEngine('idle', '');
    setActiveFileName('');
    setNotice('Queue cleared.');
  };

  const cancelConversion = () => {
    if (!busyRef.current) return;
    cancelledRef.current = true;
    resetEngine('idle', '');
    setNotice('Conversion cancelled. You can try again.');
    trackEvent('conversion_cancelled', {
      ...(activeBatchIdRef.current ? { batch_id: activeBatchIdRef.current } : {})
    });
  };

  return {
    stage, elapsed, cancelConversion,
    queue,
    isBusy,
    engineStatus,
    engineMessage,
    notice,
    activeFileName,
    addFiles,
    startConversion,
    removeItem,
    clearFinished,
    clearQueue,
    setNotice
  };
}
