const libraryService = require('../services/libraryService');
const { DEFAULT_USER } = require('../utils/constants');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../middleware/authMiddleware');

function getUserId(req) {
  if (req.user?.id) return req.user.id;
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    try {
      const decoded = jwt.verify(req.headers.authorization.split(' ')[1], JWT_SECRET);
      if (decoded?.id) return decoded.id;
    } catch (e) {
      // ignore token error, fall back to header or default
    }
  }
  return req.headers['x-user-id'] || DEFAULT_USER;
}

/**
 * GET /api/library/favorites - Get user favorites
 */
async function getFavorites(req, res) {
  const userId = getUserId(req);
  try {
    const favorites = await libraryService.getFavorites(userId);
    res.json({ favorites });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_fetch_favorites', message: err.message });
  }
}

/**
 * POST /api/library/favorites - Toggle favorite status
 */
async function toggleFavorite(req, res) {
  const userId = getUserId(req);
  const { songId, title } = req.body;

  if (!songId || !title) {
    return res.status(400).json({ error: 'Missing songId or title' });
  }

  try {
    const result = await libraryService.toggleFavorite(userId, req.body);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'failed_to_toggle_favorite', message: err.message });
  }
}

/**
 * GET /api/library/history - Get listening history
 */
async function getHistory(req, res) {
  const userId = getUserId(req);
  try {
    const history = await libraryService.getHistory(userId);
    res.json({ history });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_fetch_history', message: err.message });
  }
}

/**
 * POST /api/library/history - Record playback history
 */
async function addHistory(req, res) {
  const userId = getUserId(req);
  const { songId, title } = req.body;

  if (!songId || !title) {
    return res.status(400).json({ error: 'Missing songId or title' });
  }

  try {
    const record = await libraryService.addHistory(userId, req.body);
    res.json({ success: true, history: record });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_add_history', message: err.message });
  }
}

/**
 * GET /api/library/playlists - Get user custom playlists
 */
async function getPlaylists(req, res) {
  const userId = getUserId(req);
  try {
    const playlists = await libraryService.getPlaylists(userId);
    res.json({ playlists });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_fetch_playlists', message: err.message });
  }
}

/**
 * POST /api/library/playlists - Create custom playlist
 */
async function createPlaylist(req, res) {
  const userId = getUserId(req);
  const name = req.body.name || req.body.title;
  const { description, cover, tracks } = req.body;

  if (!name) {
    return res.status(400).json({ error: 'Playlist name is required' });
  }

  try {
    const playlist = await libraryService.createPlaylist(userId, { name, description, cover, tracks });
    res.status(201).json({ playlist });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_create_playlist', message: err.message });
  }
}

/**
 * DELETE /api/library/playlists/:id - Delete playlist
 */
async function deletePlaylist(req, res) {
  const userId = getUserId(req);
  const { id } = req.params;

  try {
    await libraryService.deletePlaylist(userId, id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_delete_playlist', message: err.message });
  }
}

/**
 * POST /api/library/playlists/:id/tracks - Add track to playlist
 */
async function addTrackToPlaylist(req, res) {
  const userId = getUserId(req);
  const { id } = req.params;
  const track = req.body;

  if (!track || (!track.id && !track.videoId && !track.songId)) {
    return res.status(400).json({ error: 'Track is required' });
  }

  try {
    const playlist = await libraryService.addTrackToPlaylist(userId, id, track);
    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found' });
    }
    res.json({ playlist });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_add_track', message: err.message });
  }
}

/**
 * DELETE /api/library/playlists/:id/tracks/:songId - Remove track from playlist
 */
async function removeTrackFromPlaylist(req, res) {
  const userId = getUserId(req);
  const { id, songId } = req.params;

  try {
    const playlist = await libraryService.removeTrackFromPlaylist(userId, id, songId);
    if (!playlist) {
      return res.status(404).json({ error: 'Playlist not found' });
    }
    res.json({ playlist });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_remove_track', message: err.message });
  }
}

const { getQueueStats } = require('../services/libraryQueue');

async function getFavoriteArtists(req, res) {
  const userId = getUserId(req);
  try {
    const artists = await libraryService.getFavoriteEntities(userId, 'artist');
    res.json({ artists });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_fetch_artists', message: err.message });
  }
}

async function toggleFavoriteArtist(req, res) {
  const userId = getUserId(req);
  const artistId = req.body.artistId || req.body.id || req.body.itemId;
  const name = req.body.name || req.body.title;
  if (!artistId || !name) {
    return res.status(400).json({ error: 'Missing artistId or name' });
  }
  try {
    const result = await libraryService.toggleFavoriteEntity(userId, 'artist', {
      itemId: artistId,
      title: name,
      subtitle: req.body.subscribers || req.body.subtitle || '',
      cover: req.body.cover || req.body.thumbnail || '',
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'failed_to_toggle_artist', message: err.message });
  }
}

async function getFavoriteAlbums(req, res) {
  const userId = getUserId(req);
  try {
    const albums = await libraryService.getFavoriteEntities(userId, 'album');
    res.json({ albums });
  } catch (err) {
    res.status(500).json({ error: 'failed_to_fetch_albums', message: err.message });
  }
}

async function toggleFavoriteAlbum(req, res) {
  const userId = getUserId(req);
  const albumId = req.body.albumId || req.body.id || req.body.itemId;
  const title = req.body.title || req.body.name;
  if (!albumId || !title) {
    return res.status(400).json({ error: 'Missing albumId or title' });
  }
  try {
    const result = await libraryService.toggleFavoriteEntity(userId, 'album', {
      itemId: albumId,
      title,
      subtitle: req.body.artist || req.body.subtitle || '',
      cover: req.body.cover || '',
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'failed_to_toggle_album', message: err.message });
  }
}

function getLibraryQueueStats(req, res) {
  res.json({ status: 'ok', queue: getQueueStats() });
}

module.exports = {
  getFavorites,
  toggleFavorite,
  getFavoriteArtists,
  toggleFavoriteArtist,
  getFavoriteAlbums,
  toggleFavoriteAlbum,
  getLibraryQueueStats,
  getHistory,
  addHistory,
  getPlaylists,
  createPlaylist,
  deletePlaylist,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
};
