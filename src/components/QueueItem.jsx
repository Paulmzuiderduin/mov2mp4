import { formatBytes } from '../utils/video';
import { trackEvent } from '../utils/analytics';

export default function QueueItem({ item, index, isBusy, onRemove }) {
  const statusLabel = (item) => {
    if (item.status === 'done') return 'Ready to download';
    if (item.status === 'converting') return `Converting ${item.progress}%`;
    if (item.status === 'error') return 'Needs another try';
    return 'Ready to convert';
  };

  return (
    <article className="queue-item" style={{ animationDelay: `${index * 40}ms` }}>
      <div className="queue-main">
        <h3>{item.file.name}</h3>
        <p>
          {formatBytes(item.file.size)} · {statusLabel(item)}
        </p>
        <div className="progress" role="progressbar" aria-label="Conversion progress" aria-valuenow={item.progress} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${item.progress}%` }} />
        </div>
        {item.methodUsed ? (
          <p className="hint item-hint">Method used: {item.methodUsed}</p>
        ) : null}
        {item.error ? <p className="error">{item.error}</p> : null}
        {item.errorDetails ? (
          <details className="error-details">
            <summary>Show technical details</summary>
            <p>{item.errorDetails}</p>
          </details>
        ) : null}
      </div>
      <div className="queue-actions">
        {item.downloadUrl ? (
          <a
            className="button button-primary"
            href={item.downloadUrl}
            download={item.outputName}
            onClick={() => { trackEvent('download_clicked', {format: 'mp4', file_count: 1}); trackEvent('mp4_downloaded', {
              method: item.methodUsed || 'unknown',
              input_mb: Math.round(item.file.size / (1024 * 1024))
            }); }}
          >
            Download MP4
          </a>
        ) : null}
        <button
          type="button"
          className="button button-ghost"
          disabled={isBusy && item.status === 'converting'}
          onClick={() => onRemove(item.id)}
        >
          Remove
        </button>
      </div>
    </article>
  );
}
