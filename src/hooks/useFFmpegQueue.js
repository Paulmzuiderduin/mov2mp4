import { useState, useRef, useEffect } from 'react';
import { fetchFile } from '@ffmpeg/util';
import {
  createFFmpeg,
  buildConversionPlans,
  tryCommands,
  normalizeErrorMessage,
  buildFriendlyErrorSummary,
  classifyConversionFailure
} from '../utils/ffmpeg';
import { makeId, safeDownloadName } from '../utils/video';
import { trackEvent } from '../utils/analytics';

export function useFFmpegQueue() {
  const ffmpegRef = useRef(null);
  const cancelledRef = useRef(false);
  const busyRef = useRef(false);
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
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  useEffect(() => {
    return () => {
      ffmpegRef.current?.terminate();
      queueRef.current.forEach((item) => {
        if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
      });
    };
  }, []);

  const ensureEngine = async () => {
    if (ffmpegRef.current) return ffmpegRef.current;
    if (engineStatus === 'loading') throw new Error('Engine is still loading.');

    setStage('Loading converter');
    setEngineStatus('loading');
    setEngineMessage('Loading the converter for the first time...');

    try {
      const ffmpeg = await createFFmpeg(({ progress }) => {
        const id = activeItemIdRef.current;
        if (!id) return;
        const nextProgress = Math.max(0, Math.min(99, Math.round(progress * 100)));
        setQueue((prev) =>
          prev.map((item) =>
            item.id === id ? { ...item, progress: Math.max(item.progress, nextProgress) } : item
          )
        );
      }, (engine) => { ffmpegRef.current = engine; });
      if (cancelledRef.current) throw new Error('Conversion cancelled');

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
      ffmpegRef.current?.terminate();
      ffmpegRef.current = null;
      setEngineStatus(cancelledRef.current ? 'idle' : 'error');
      setEngineMessage('Could not load the converter in this browser.');
      throw error;
    }
  };

  const addFiles = (fileList, ACCEPT_PATTERN) => {
    const picked = Array.from(fileList || []);
    if (!picked.length) return;

    const valid = picked.filter((file) => ACCEPT_PATTERN.test(file.name));
    const invalidCount = picked.length - valid.length;

    if (invalidCount > 0) {
      trackEvent('file_rejected', {
        reason: 'unsupported_file_extension',
        rejected_count: invalidCount
      });
    }

    const existing = new Set(queueRef.current.map((item) => `${item.file.name}:${item.file.size}`));
    const additions = valid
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
        methodUsed: ''
      }));

    const duplicateCount = valid.length - additions.length;
    const messages = [];
    if (additions.length > 0) messages.push(`${additions.length} file${additions.length === 1 ? '' : 's'} added.`);
    if (invalidCount > 0) messages.push(`${invalidCount} skipped because only .MOV files are supported.`);
    if (duplicateCount > 0) messages.push(`${duplicateCount} already in the list.`);
    setNotice(messages.join(' '));

    if (additions.length > 0) {
      trackEvent('files_added', {
        file_count: additions.length,
        total_input_mb: Math.round(additions.reduce((total, item) => total + item.file.size, 0) / (1024 * 1024)),
        invalid_count: invalidCount,
        duplicate_count: duplicateCount
      });
      setQueue((prev) => prev.concat(additions));
    }
  };

  const runConversionForItem = async (item, currentSpeedMode) => {
    const ffmpeg = await ensureEngine();
    const startedAt = Date.now();
    ffmpegLogRef.current = [];
    const inputName = `input-${item.id}.mov`;
    const outputName = `output-${item.id}.mp4`;

    const logTail = () => {
      const lines = ffmpegLogRef.current.filter(Boolean);
      if (!lines.length) return '';
      return `Last ffmpeg logs: ${lines.slice(-6).join(' | ')}`;
    };

    const plans = buildConversionPlans(inputName, outputName, currentSpeedMode);

    try {
      setStage('Reading video');
      await ffmpeg.writeFile(inputName, await fetchFile(item.file));
      const methodUsed = await tryCommands(ffmpeg, plans, logTail, (label) => {
        setStage(label.includes('copy') ? 'Copying video' : 'Converting video');
        ffmpegLogRef.current = [];
        setQueue(prev => prev.map(entry => entry.id === item.id ? {...entry, progress: 0} : entry));
      }, () => cancelledRef.current);
      setStage('Preparing download');
      const data = await ffmpeg.readFile(outputName);
      if (cancelledRef.current) throw new Error('Conversion cancelled');
      if (!(data instanceof Uint8Array) || data.byteLength === 0) {
        throw new Error(logTail() ? `No output. ${logTail()}` : 'No output produced.');
      }
      const blob = new Blob([data.buffer], { type: 'video/mp4' });
      const downloadUrl = URL.createObjectURL(blob);

      const durationSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      trackEvent('conversion_succeeded', {
        mode: currentSpeedMode,
        method: methodUsed,
        input_mb: Math.round(item.file.size / (1024 * 1024)),
        output_mb: Math.round(blob.size / (1024 * 1024)),
        duration_seconds: durationSeconds
      });

      setQueue((prev) =>
        prev.map((entry) =>
          entry.id === item.id
            ? { ...entry, status: 'done', progress: 100, downloadUrl, methodUsed }
            : entry
        )
      );

      setNotice(`${item.file.name} finished in ~${durationSeconds}s.`);
    } finally {
      try { await ffmpeg.deleteFile(inputName); } catch (e) {}
      try { await ffmpeg.deleteFile(outputName); } catch (e) {}
    }
  };

  const startConversion = async (currentSpeedMode) => {
    const pendingIds = queueRef.current
      .filter((item) => item.status === 'queued' || item.status === 'error')
      .map((item) => item.id);

    if (!pendingIds.length || busyRef.current) return;
    busyRef.current = true;
    cancelledRef.current = false;
    setElapsed(0);

    trackEvent('conversion_started', {
      file_count: pendingIds.length,
      mode: currentSpeedMode
    });

    setIsBusy(true);
    setNotice('');

    try {
      for (const id of pendingIds) {
        if (cancelledRef.current) break;
        const item = queueRef.current.find((entry) => entry.id === id);
        if (!item) continue;

        activeItemIdRef.current = id;
        setActiveFileName(item.file.name);
        setQueue((prev) =>
          prev.map((entry) =>
            entry.id === id ? { ...entry, status: 'converting', progress: 0, error: '', errorDetails: '' } : entry
          )
        );

        try {
          await runConversionForItem(item, currentSpeedMode);
        } catch (error) {
          if (cancelledRef.current) {
            setQueue(prev => prev.map(entry => entry.id === id ? {...entry, status: 'queued', progress: 0} : entry));
            break;
          }
          const details = normalizeErrorMessage(error);
          trackEvent('conversion_failed', {
            mode: currentSpeedMode,
            input_mb: Math.round(item.file.size / (1024 * 1024)),
            source_extension: 'mov',
            source_mime_type: item.file.type || 'unknown',
            failure_category: classifyConversionFailure(details)
          });
          setQueue((prev) =>
            prev.map((entry) =>
              entry.id === id ? { ...entry, status: 'error', error: buildFriendlyErrorSummary(details, currentSpeedMode), errorDetails: details, progress: 0 } : entry
            )
          );
        }
      }
    } finally {
      activeItemIdRef.current = null;
      setActiveFileName('');
      setIsBusy(false);
      busyRef.current = false;
      setStage('');
    }
  };

  const removeItem = (id) => {
    setQueue((prev) =>
      prev.filter((item) => {
        if (item.id === id && item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
        return item.id !== id;
      })
    );
  };

  const clearQueue = () => {
    setQueue((prev) => {
      prev.forEach((item) => {
        if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
      });
      return [];
    });
    setActiveFileName('');
    setNotice('Queue cleared.');
  };

  const cancelConversion = () => {
    cancelledRef.current = true;
    ffmpegRef.current?.terminate();
    ffmpegRef.current = null;
    setEngineStatus('idle');
    setEngineMessage('');
    setNotice('Conversion cancelled. You can try again.');
    trackEvent('conversion_cancelled');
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
    clearQueue,
    setNotice
  };
}
