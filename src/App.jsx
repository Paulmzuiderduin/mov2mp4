import { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import { useFFmpegQueue } from './hooks/useFFmpegQueue';
import { ACCEPT_PATTERN, LARGE_FILE_THRESHOLD_BYTES, getOverviewStatus } from './utils/ffmpeg';
import { formatBytes, uniqueArchiveName } from './utils/video';
import { trackEvent } from './utils/analytics';

import Hero from './components/Hero';
import ConverterPanel from './components/ConverterPanel';
import QueueItem from './components/QueueItem';
import SecuritySection from './components/SecuritySection';

export default function App() {
  const resultsRef = useRef(null);
  const [speedMode, setSpeedMode] = useState('fastest');
  const [isDragging, setIsDragging] = useState(false);
  const [theme, setTheme] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('theme') || 'auto';
    }
    return 'auto';
  });

  const {
    stage, elapsed, cancelConversion,
    queue,
    isBusy,
    engineStatus,
    notice,
    activeFileName,
    addFiles,
    startConversion,
    removeItem,
    clearQueue,
    setNotice
  } = useFFmpegQueue();

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'auto') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', theme);
    }
    localStorage.setItem('theme', theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  const doneCount = useMemo(() => queue.filter((item) => item.status === 'done').length, [queue]);
  useEffect(() => {
    if (doneCount > 0 && window.matchMedia('(max-width: 860px)').matches) {
      resultsRef.current?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    }
  }, [doneCount]);
  const queuedCount = useMemo(() => queue.filter((item) => item.status === 'queued' || item.status === 'error').length, [queue]);

  const largestFile = useMemo(() => {
    return queue.reduce((largest, item) => (item.file.size > largest.file.size ? item : largest), {
      file: { size: 0 }
    });
  }, [queue]);

  const overviewStatus = useMemo(
    () => getOverviewStatus(engineStatus, isBusy, queue.length, queuedCount, doneCount, activeFileName),
    [activeFileName, doneCount, engineStatus, isBusy, queue.length, queuedCount]
  );

  const handleDownloadAll = async () => {
    const finishedItems = queue.filter(item => item.status === 'done' && item.downloadUrl);
    if (finishedItems.length === 0) return;

    setNotice('Creating ZIP archive...');
    const zip = new JSZip();
    const names = new Set();

    try {
      await Promise.all(finishedItems.map(async (item) => {
        const response = await fetch(item.downloadUrl);
        const blob = await response.blob();
        zip.file(uniqueArchiveName(item.outputName, names), blob);
      }));

      const content = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(content);
      const link = document.createElement('a');
      link.href = url;
      link.download = `converted-videos-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      setNotice(`ZIP archive created with ${finishedItems.length} files.`);
      trackEvent('download_clicked', { format: 'zip', file_count: finishedItems.length });
      trackEvent('zip_downloaded', { file_count: finishedItems.length });
    } catch (error) {
      setNotice('Failed to create ZIP archive.');
    }
  };

  const modeDescription = speedMode === 'fastest'
    ? 'Recommended for most files. It tries the quickest route first and only re-encodes when needed.'
    : 'Always exports H.264 video and AAC audio for wider playback support. Slower, and may change quality.';

  const largeFileNote = largestFile.file.size >= LARGE_FILE_THRESHOLD_BYTES
    ? `Large file detected (${formatBytes(largestFile.file.size)}). Conversion may take longer in this tab.`
    : 'Large videos can take longer because conversion happens in your browser.';

  return (
    <div className="app-shell">
      <div className="background-orb background-orb-a" />
      <div className="background-orb background-orb-b" />

      <button
        className="theme-toggle"
        onClick={toggleTheme}
        aria-label="Toggle dark mode"
      >
        {theme === 'dark' ? '☀️' : '🌙'}
      </button>

      <main className="page">
        <Hero />

        <section className="top-layout">
          <ConverterPanel
            isDragging={isDragging}
            setIsDragging={setIsDragging}
            handleDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              addFiles(e.dataTransfer.files, ACCEPT_PATTERN);
            }}
            speedMode={speedMode}
            setSpeedMode={(mode) => {
              if (mode !== speedMode) trackEvent('mode_changed', { mode });
              setSpeedMode(mode);
            }}
            isBusy={isBusy}
            queuedCount={queuedCount}
            hasItems={queue.length > 0}
            onAddFiles={(files) => addFiles(files, ACCEPT_PATTERN)}
            onStartConversion={() => startConversion(speedMode)}
            onClearQueue={clearQueue}
            onDownloadAll={handleDownloadAll}
            doneCount={doneCount}
            modeDescription={modeDescription}
            largeFileNote={largeFileNote}
          />

          <section ref={resultsRef} className="status-panel results-panel">
            <div aria-live="polite">
              <p className="status-kicker">Your videos</p>
              <h2 className="status-title">{isBusy ? stage || 'Starting converter' : overviewStatus.title}</h2>
              <p className="status-detail">{isBusy ? elapsed + 's elapsed. Keep this tab open.' : overviewStatus.detail}</p>
            </div>
            {isBusy && <button className="button button-secondary" onClick={cancelConversion}>Cancel conversion</button>}
            {notice && <p className="hint" role="status">{notice}</p>}
            <section className="queue">
              {queue.length === 0 ? (
                <article className="empty-card">
                  <h2>No files yet</h2>
                  <p>Add one or more .MOV files to start the conversion.</p>
                </article>
              ) : (
                queue.map((item, index) => (
                  <QueueItem
                    key={item.id}
                    item={item}
                    index={index}
                    isBusy={isBusy}
                    onRemove={removeItem}
                  />
                ))
              )}
            </section>

          </section>
        </section>
        <SecuritySection />
      </main>
    </div>
  );
}
