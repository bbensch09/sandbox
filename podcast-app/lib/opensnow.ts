/**
 * OpenSnow "Daily Snow" emails have a fixed shape: masthead and title, a
 * "Read on OpenSnow" link, the forecast, then alert settings and legal footer.
 * Cutting at those two markers is exact, so these skip the generic cleanup and
 * its review hold.
 */

const START = /read on opensnow/i;
const END = /update your snow alert settings|unsubscribe from all snow alerts|you received this email because/i;

/** Shorter than this and the markers probably didn't mean what we think. */
const MIN_FORECAST_CHARS = 500;

/** The forecast as read-aloud paragraphs, or null if this isn't one. */
export function cleanOpenSnow(text: string): string | null {
  if (!/opensnow\.com/i.test(text)) return null;

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => START.test(l));
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && END.test(l));
  if (end === -1) return null;

  const body = lines
    .slice(start + 1, end)
    .join('\n')
    // Gmail writes links as <url> on their own line, sometimes wrapped.
    .replace(/<https?:\/\/[^>]*>/g, '')
    .replace(/\[image:[^\]]*\]/gi, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\(?https?:\/\/\S+/g, '');

  const paragraphs: string[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length) paragraphs.push(current.join(' '));
    current = [];
  };

  for (const raw of body.split('\n')) {
    const heading = /^\s*#{1,6}\s+/.test(raw) || /^\s*\*[^*]+:\*\s*$/.test(raw);
    const line = raw
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^[\s|]+|[\s|]+$/g, '')
      .replace(/\*/g, '')
      .trim();
    if (!line) {
      flush();
    } else if (heading || /^(summary|short term forecast|extended forecast)$/i.test(line)) {
      // Its own paragraph, ending in a full stop, so the voice pauses.
      flush();
      paragraphs.push(line.replace(/[:.]?$/, '.'));
    } else {
      current.push(line); // re-join soft-wrapped lines
    }
  }
  flush();

  const result = paragraphs.join('\n\n');
  return result.length >= MIN_FORECAST_CHARS ? result : null;
}
