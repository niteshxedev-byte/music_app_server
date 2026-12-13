// Lyrics Service: fetches word-synced & line-synced lyrics from binimum, lrc.red, lrclib, or fallbacks
const { cacheWrap } = require('../config/redis.connection');

function parseTimestamp(timeStr) {
  // Parses "01:23.45", "01:23", "00:01:23.450", "3.600", "3.600s", or "3600ms" into seconds (float)
  if (!timeStr) return 0;
  const str = String(timeStr).trim();

  // 1. Clock format with colons: "mm:ss.ms" or "hh:mm:ss.ms"
  if (str.includes(':')) {
    const parts = str.split(':');
    if (parts.length === 2) {
      const mins = parseFloat(parts[0]) || 0;
      const secs = parseFloat(parts[1]) || 0;
      return Math.max(0, mins * 60 + secs);
    } else if (parts.length === 3) {
      const hours = parseFloat(parts[0]) || 0;
      const mins = parseFloat(parts[1]) || 0;
      const secs = parseFloat(parts[2]) || 0;
      return Math.max(0, hours * 3600 + mins * 60 + secs);
    }
  }

  // 2. Units: ms, s, m, h
  if (str.endsWith('ms')) {
    const ms = parseFloat(str.slice(0, -2)) || 0;
    return Math.max(0, ms / 1000);
  }
  if (str.endsWith('s')) {
    const s = parseFloat(str.slice(0, -1)) || 0;
    return Math.max(0, s);
  }
  if (str.endsWith('m')) {
    const m = parseFloat(str.slice(0, -1)) || 0;
    return Math.max(0, m * 60);
  }
  if (str.endsWith('h')) {
    const h = parseFloat(str.slice(0, -1)) || 0;
    return Math.max(0, h * 3600);
  }

  // 3. Plain decimal or integer seconds: e.g. "3.600", "10.656", "0"
  const val = parseFloat(str);
  return isNaN(val) ? 0 : Math.max(0, val);
}

function parseTtmlToLines(ttmlText) {
  if (!ttmlText) return [];
  const lines = [];
  // Match <p ...>...</p>
  const pRegex = /<p\s+([^>]*)>([\s\S]*?)<\/p>/gi;
  let match;
  while ((match = pRegex.exec(ttmlText)) !== null) {
    const pAttrs = match[1];
    const content = match[2];
    let beginMatch = pAttrs.match(/begin="([^"]+)"/i);
    if (!beginMatch) {
      beginMatch = content.match(/begin="([^"]+)"/i);
    }
    const beginTime = beginMatch ? parseTimestamp(beginMatch[1]) : 0;
    // Strip XML/HTML tags inside p
    let text = content.replace(/<[^>]+>/g, '').trim();
    // Decode basic entities
    text = text
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'");
    if (text) {
      lines.push({ time: parseFloat(beginTime.toFixed(2)), text });
    }
  }

  lines.sort((a, b) => a.time - b.time);

  // If first vocal line starts at or after 2.5s, prepend an Apple Music instrumental indicator at time 0
  // so that playback starting at 0:00 displays the 3-dot rhythm wave instead of blank or desynced state
  if (lines.length > 0 && lines[0].time >= 2.5) {
    lines.unshift({ time: 0, text: '•••' });
  }

  return lines;
}

function parseLrcToLines(lrcText) {
  if (!lrcText) return [];
  const lines = [];
  const rawLines = lrcText.split(/\r?\n/);
  const timeTagRegex = /\[(\d{1,2}:\d{2}(?:\.\d{1,3})?)\]/g;

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Skip metadata headers like [ti:...], [ar:...], [al:...], [by:...], [offset:...]
    if (/^\[(ti|ar|al|by|offset|length|re|ve):/i.test(trimmed)) continue;

    const matches = [...trimmed.matchAll(timeTagRegex)];
    if (matches.length > 0) {
      const text = trimmed.replace(timeTagRegex, '').trim();
      if (text && !text.startsWith('作词') && !text.startsWith('作曲') && !text.startsWith('编曲') && !text.startsWith('by:')) {
        for (const m of matches) {
          const time = parseTimestamp(m[1]);
          lines.push({ time: parseFloat(time.toFixed(2)), text });
        }
      }
    }
  }

  lines.sort((a, b) => a.time - b.time);

  // If first vocal line starts at or after 2.5s, add instrumental intro at 0
  if (lines.length > 0 && lines[0].time >= 2.5) {
    lines.unshift({ time: 0, text: '•••' });
  }

  return lines;
}

async function fetchLyrics({ title, artist, album, duration, videoId }) {
  if (!title) return null;

  const cleanTitle = title.replace(/\([^)]*\)|\[[^\]]*\]/g, '').trim();
  const cleanArtist = (artist || '').split(',')[0].trim();

  const cacheKey = `lyrics:${videoId || `${cleanArtist.toLowerCase()}:${cleanTitle.toLowerCase()}`}`;
  return cacheWrap(cacheKey, 86400, async () => fetchLyricsUncached({ cleanTitle, cleanArtist, duration }));
}

async function fetchLyricsUncached({ cleanTitle, cleanArtist, duration }) {

  // 1. Try BiniLyrics & lrc.red
  try {
    const queryUrl = `https://lyrics-api.binimum.org/?track=${encodeURIComponent(cleanTitle)}&artist=${encodeURIComponent(cleanArtist)}`;
    const biniRes = await fetch(queryUrl, { signal: AbortSignal.timeout(3000) });
    if (biniRes.ok) {
      const biniData = await biniRes.json();
      const firstHit = biniData?.results?.[0];
      if (firstHit?.lyricsUrl) {
        const ttmlRes = await fetch(firstHit.lyricsUrl, { signal: AbortSignal.timeout(3000) });
        if (ttmlRes.ok) {
          const ttml = await ttmlRes.text();
          const parsed = parseTtmlToLines(ttml);
          const hasValidTimestamps = parsed.some((l) => l.time > 0);
          if (parsed.length > 0 && hasValidTimestamps) {
            return {
              source: 'lrc.red',
              synced: true,
              lines: parsed,
            };
          }
        }
      }
    }
  } catch (err) {
    // Continue to next provider
  }

  // 2. Try LRCLIB
  try {
    const lrclibUrl = `https://lrclib.net/api/get?track_name=${encodeURIComponent(cleanTitle)}&artist_name=${encodeURIComponent(cleanArtist)}`;
    const lrcRes = await fetch(lrclibUrl, {
      headers: { 'User-Agent': 'BitChord-Web/1.0.0 (https://github.com/kushagrasinghx/BitChord)' },
      signal: AbortSignal.timeout(3000),
    });
    if (lrcRes.ok) {
      const data = await lrcRes.json();
      if (data?.syncedLyrics) {
        const parsed = parseLrcToLines(data.syncedLyrics);
        const hasValidTimestamps = parsed.some((l) => l.time > 0);
        if (parsed.length > 0 && hasValidTimestamps) {
          return {
            source: 'lrclib',
            synced: true,
            lines: parsed,
          };
        }
      } else if (data?.plainLyrics) {
        const rawLines = data.plainLyrics
          .split(/\r?\n/)
          .map((t) => t.trim())
          .filter(Boolean);
        const songDuration = duration || 180;
        const interval = Math.max(3, (songDuration - 6) / Math.max(1, rawLines.length));
        const plain = rawLines.map((text, idx) => ({
          time: parseFloat((idx * interval).toFixed(2)),
          text,
        }));
        if (plain.length > 0 && plain[0].time >= 2.5) {
          plain.unshift({ time: 0, text: '•••' });
        }
        return {
          source: 'lrclib-plain',
          synced: false,
          lines: plain,
        };
      }
    }
  } catch (err) {
    // Continue to fallback
  }

  return null;
}

module.exports = {
  fetchLyrics,
  parseTtmlToLines,
  parseLrcToLines,
};

