// Time formatting and clock-synchronization utilities

/**
 * Format seconds into "M:SS" string
 * @param {number} sec 
 * @returns {string}
 */
function formatDuration(sec) {
  if (!sec || isNaN(sec)) return '3:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

/**
 * Calculate the exact playhead position in milliseconds at a given server time
 * @param {object} playback - playback state { isPlaying, positionMs, anchorMs, track }
 * @param {number} serverMs - current server epoch ms
 * @returns {number} position in ms
 */
function getPositionAt(playback, serverMs = Date.now()) {
  if (!playback || !playback.isPlaying) {
    return playback?.positionMs || 0;
  }
  const elapsed = Math.max(0, serverMs - (playback.anchorMs || serverMs));
  const pos = (playback.positionMs || 0) + elapsed;
  if (playback.track && playback.track.durationMs && playback.track.durationMs > 0) {
    return Math.min(pos, playback.track.durationMs);
  }
  return pos;
}

module.exports = {
  formatDuration,
  getPositionAt,
};
