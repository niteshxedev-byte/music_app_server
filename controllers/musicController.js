const {
  searchMusic,
  getArtistDetails,
  getAlbumDetails,
  getUpNextTracks,
  getHomeFeedData,
  getExploreData,
  getSearchSuggestions,
} = require('../services/innertubeService');
const { fetchLyrics } = require('../services/lyricsService');
const { pipeAudioStream, resolveStreamUrl } = require('../services/streamService');
const {
  getPersonalizedRecommendations,
  recordRecommendationFeedback,
} = require('../services/recommendationService');
const { evaluateUserRecommendations } = require('../services/recommenderEvalService');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../middleware/authMiddleware');
const { DEFAULT_USER } = require('../utils/constants');

function getUserId(req) {
  if (req.user?.id) return req.user.id;
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    try {
      const decoded = jwt.verify(req.headers.authorization.split(' ')[1], JWT_SECRET);
      if (decoded?.id) return decoded.id;
    } catch {
      // fallback to x-user-id or default
    }
  }
  return req.headers['x-user-id'] || DEFAULT_USER;
}

/**
 * GET /api/music/explore - Returns live hero, trending songs, and new releases from YouTube Music
 */
async function getExplore(req, res) {
  try {
    const data = await getExploreData();
    res.json({
      status: 'ok',
      data,
    });
  } catch (err) {
    console.error('[MusicController.getExplore] Error:', err.message);
    res.status(500).json({
      status: 'error',
      message: `Failed to load explore feed: ${err.message}`,
      data: { hero: [], bestNewSongs: [], newThisWeek: [] },
    });
  }
}

/**
 * GET /api/music/search?q=:query - Fuzzy search across songs, artists, albums
 */
async function search(req, res) {
  const query = req.query.q;
  if (!query) {
    return res.status(400).json({ error: 'Missing query parameter q' });
  }

  try {
    const { songs, artists, albums, top } = await searchMusic(query, 20);
    res.json({
      status: 'ok',
      query,
      results: songs, // Backward compatibility
      songs,
      artists,
      albums,
      top,
    });
  } catch (err) {
    console.error('[MusicController.search] Error:', err.message);
    res.status(500).json({
      status: 'error',
      message: `Search failed: ${err.message}`,
      results: [],
      songs: [],
      artists: [],
      albums: [],
      top: null,
    });
  }
}

/**
 * GET /api/music/artist/:id - Full Artist page with banner, top tracks & discography
 */
async function getArtist(req, res) {
  const { id } = req.params;
  if (!id) {
    return res.status(400).json({ error: 'Missing artist id' });
  }

  try {
    const artistData = await getArtistDetails(id);
    res.json({
      status: 'ok',
      data: artistData,
    });
  } catch (err) {
    console.error(`[MusicController.getArtist] Error fetching ${id}:`, err.message);
    res.status(500).json({
      status: 'error',
      message: `Failed to load artist details: ${err.message}`,
    });
  }
}

/**
 * GET /api/music/album/:id - Album detail view with tracklist and cover art
 */
async function getAlbum(req, res) {
  const { id } = req.params;
  if (!id) {
    return res.status(400).json({ error: 'Missing album id' });
  }

  try {
    const albumData = await getAlbumDetails(id);
    res.json({
      status: 'ok',
      data: albumData,
    });
  } catch (err) {
    console.error(`[MusicController.getAlbum] Error fetching ${id}:`, err.message);
    res.status(500).json({
      status: 'error',
      message: `Failed to load album details: ${err.message}`,
    });
  }
}

/**
 * GET /api/music/home?page=1 - Paginated real-time home feed from YouTube Music
 */
async function getHome(req, res) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  try {
    const data = await getHomeFeedData(page);
    res.json({
      status: 'ok',
      data,
    });
  } catch (err) {
    console.error('[MusicController.getHome] Error:', err.message);
    res.json({ status: 'ok', data: { page, quickPicks: [], sections: [], hasMore: false } });
  }
}

/**
 * GET /api/music/upnext/:videoId - Queue and autoplay recommendations
 */
async function getUpNext(req, res) {
  const { videoId } = req.params;
  if (!videoId) return res.json({ status: 'ok', tracks: [] });

  try {
    const tracks = await getUpNextTracks(videoId, 25);
    res.json({
      status: 'ok',
      tracks,
    });
  } catch (err) {
    console.error(`[MusicController.getUpNext] Error for ${videoId}:`, err.message);
    res.json({ status: 'ok', tracks: [] });
  }
}

/**
 * GET /api/music/suggestions?q=:query - Typeahead autocomplete predictions
 */
async function getSuggestions(req, res) {
  const query = req.query.q;
  if (!query) return res.json({ suggestions: [] });

  try {
    const suggestions = await getSearchSuggestions(query);
    res.json({ suggestions });
  } catch (err) {
    res.json({ suggestions: [] });
  }
}

/**
 * GET /api/music/lyrics - Synced time-stamped lyrics retrieval
 */
async function getLyrics(req, res) {
  const { title, artist, album, duration, videoId } = req.query;

  try {
    const lyricsData = await fetchLyrics({ title, artist, album, duration, videoId });
    if (lyricsData) {
      return res.json({
        status: 'ok',
        ...lyricsData,
      });
    }
  } catch (err) {
    console.warn('[MusicController.getLyrics] Fetch failed:', err.message);
  }

  // Fallback synced lyrics
  res.json({
    status: 'ok',
    source: 'fallback',
    synced: true,
    lines: [
      { time: 0, text: '•••' },
      { time: 5, text: `Playing: ${title?.trim() || 'Selected Track'}` },
      { time: 10, text: `♪ ${artist?.trim() || 'Instrumental'} ♪` }
    ],



  });
}

/**
 * GET /api/music/prefetch/:videoId - Warm stream URL cache before playback
 */
async function prefetchTrack(req, res) {
  const { videoId } = req.params;
  if (!videoId) {
    return res.status(400).json({ error: 'Missing videoId' });
  }
  try {
    await resolveStreamUrl(videoId);
    res.json({ status: 'ok', videoId, prefetched: true });
  } catch (err) {
    res.json({ status: 'ok', videoId, prefetched: false });
  }
}

/**
 * GET /api/music/recommendations - TensorFlow.js personalized recommendations
 */
async function getRecommendations(req, res) {
  const userId = getUserId(req);
  const limit = Number(req.query.limit) || 20;
  const forceRefresh = req.query.refresh === 'true';

  try {
    const result = await getPersonalizedRecommendations(userId, limit, forceRefresh);
    res.json({
      status: 'ok',
      userId,
      ...result,
    });
  } catch (err) {
    console.error('[MusicController] getRecommendations error:', err.message);
    res.status(500).json({ error: 'failed_to_generate_recommendations', message: err.message });
  }
}

/**
 * GET /api/music/recommendations/eval - Temporal-split offline evaluation (Recall@K, NDCG@K, MRR)
 */
async function evaluateRecommendations(req, res) {
  const userId = getUserId(req);
  const k = Math.min(25, Math.max(1, Number(req.query.k) || 10));
  try {
    const result = await evaluateUserRecommendations(userId, k);
    res.json({ userId, ...result });
  } catch (err) {
    console.error('[MusicController] evaluateRecommendations error:', err.message);
    res.status(500).json({ error: 'failed_to_evaluate_recommendations', message: err.message });
  }
}

/**
 * POST /api/music/recommendations/feedback - Record play/like/skip for UCB bandit
 */
async function postRecommendationFeedback(req, res) {
  const userId = getUserId(req);
  const { videoId, artist, action } = req.body || {};
  if (!videoId && !artist) {
    return res.status(400).json({ error: 'Missing videoId or artist' });
  }
  try {
    const result = await recordRecommendationFeedback(userId, { videoId, artist, action });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'failed_to_record_feedback', message: err.message });
  }
}

/**
 * GET /api/music/stream/:videoId - Direct seekable HTTP 206 range request audio stream
 */
async function streamAudio(req, res) {
  return pipeAudioStream(req, res);
}

module.exports = {
  getExplore,
  search,
  getArtist,
  getAlbum,
  getHome,
  getUpNext,
  getSuggestions,
  getLyrics,
  prefetchTrack,
  getRecommendations,
  evaluateRecommendations,
  postRecommendationFeedback,
  streamAudio,
};
