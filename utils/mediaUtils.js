/**
 * Robust thumbnail extractor: extracts highest-res URL, upgrades Google usercontent to 544x544,
 * and falls back to authentic YouTube video artwork or artist fallback.
 * @param {object|Array} thumbObj 
 * @param {string|null} videoId 
 * @returns {string|null}
 */
function extractBestThumbnail(thumbObj, videoId = null) {
  let url = null;
  if (Array.isArray(thumbObj)) {
    const sorted = [...thumbObj].sort((a, b) => (b.width || 0) - (a.width || 0));
    url = sorted[0]?.url || thumbObj[0]?.url;
  } else if (thumbObj?.contents && Array.isArray(thumbObj.contents)) {
    const sorted = [...thumbObj.contents].sort((a, b) => (b.width || 0) - (a.width || 0));
    url = sorted[0]?.url || thumbObj.contents[0]?.url;
  } else if (typeof thumbObj?.url === 'string') {
    url = thumbObj.url;
  }

  // Fallback to standard YouTube high quality thumbnail if videoId available
  if (!url && videoId) {
    return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  }

  if (typeof url === 'string') {
    // If it's a googleusercontent / ggpht URL, upgrade thumbnail size to 544x544 for crystal-clear artwork
    if (url.includes('googleusercontent.com') || url.includes('ggpht.com')) {
      return url.replace(/=w\d+-h\d+[^&]*/, '=w544-h544-l90-rj');
    }
  }

  return url;
}

module.exports = {
  extractBestThumbnail,
};
