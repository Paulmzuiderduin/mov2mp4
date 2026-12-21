import { useRef } from 'react';

export default function ConverterPanel({
  isDragging,
  setIsDragging,
  handleDrop,
  speedMode,
  setSpeedMode,
  isBusy,
  isZipping,
  queuedCount,
  hasItems,
  onAddFiles,
  onStartConversion,
  onClearQueue,
  onClearFinished,
  onDownloadAll,
  doneCount,
  modeDescription,
  largeFileNote
}) {
  const inputRef = useRef(null);
  const controlsLocked = isBusy || isZipping;

  const triggerPicker = () => {
    if (!controlsLocked && inputRef.current) inputRef.current.click();
  };

  return (
    <div
      className={`converter-panel ${isDragging ? 'is-dragging' : ''}`}
      onDragOver={(event) => {
        if (controlsLocked) return;
        event.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(event) => {
        if (controlsLocked) {
          event.preventDefault();
          setIsDragging(false);
          return;
        }
        handleDrop(event);
      }}
    >
      <div className="converter-panel-header">
        <p className="converter-kicker">Start Here</p>
        <h2 className="converter-title">Convert your .MOV to MP4</h2>
        <p className="converter-sub">
          Add a .MOV file. Conversion runs in this tab, then your MP4 is ready to download.
        </p>
      </div>

      <section className="dropzone">
        <div>
          <strong>Drop .MOV files here</strong>
          <p>or choose files manually</p>
        </div>

        <details className="advanced-options"><summary>Conversion options</summary>
        <div className="speed-mode" aria-label="Conversion mode">
          <span className="speed-label">Mode</span>
          <button
            type="button"
            className={`mode-pill ${speedMode === 'fastest' ? 'is-active' : ''}`}
            onClick={() => setSpeedMode('fastest')}
            aria-pressed={speedMode === 'fastest'}
            disabled={controlsLocked}
          >
            Fastest (recommended)
          </button>
          <button
            type="button"
            className={`mode-pill ${speedMode === 'balanced' ? 'is-active' : ''}`}
            onClick={() => setSpeedMode('balanced')}
            aria-pressed={speedMode === 'balanced'}
            disabled={controlsLocked}
          >
            Best compatibility
          </button>
        </div>

        <p className="speed-note">{modeDescription}</p></details>

        <div className="actions">
          <button
            type="button"
            onClick={triggerPicker}
            className={`button ${hasItems ? 'button-secondary' : 'button-primary'} choose-cta`}
            disabled={controlsLocked}
          >
            Choose files
          </button>
          <button
            type="button"
            onClick={onStartConversion}
            className="button button-primary primary-cta"
            disabled={controlsLocked || queuedCount === 0}
          >
            {isBusy ? 'Converting...' : 'Convert to MP4'}
          </button>
          {doneCount > 1 && (
            <button
              type="button"
              onClick={onDownloadAll}
              className="button button-accent"
              disabled={controlsLocked}
            >
              {isZipping ? 'Creating ZIP...' : 'Download All (ZIP)'}
            </button>
          )}
          {doneCount > 0 && (
            <button
              type="button"
              onClick={onClearFinished}
              className="button button-ghost"
              disabled={controlsLocked}
            >
              Clear finished
            </button>
          )}
          <button
            type="button"
            onClick={onClearQueue}
            className="button button-ghost"
            disabled={!hasItems || controlsLocked}
          >
            Clear
          </button>
        </div>

        <div className="large-file-note" role="status" aria-live="polite">
          <strong>Before you start:</strong>
          <span>{largeFileNote}</span>
        </div>

        <input
          ref={inputRef}
          type="file"
          accept=".mov,video/quicktime"
          multiple
          disabled={controlsLocked}
          onChange={(event) => { onAddFiles(event.target.files); event.target.value = ''; }}
          hidden
        />
      </section>
    </div>
  );
}
