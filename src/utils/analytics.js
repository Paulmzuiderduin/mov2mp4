function isUmamiAvailable() {
  return typeof window !== 'undefined' && typeof window.umami?.track === 'function';
}

// Keep event data useful for product decisions without sending filenames or video content.
export function trackEvent(name, data = {}) {
  if (!isUmamiAvailable()) return;

  try {
    Promise.resolve(window.umami.track(name, data)).catch(() => {});
  } catch {
    // Analytics must never interrupt a conversion.
  }
}
