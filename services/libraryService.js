let Favorite = null;
let History = null;
let Playlist = null;
let FavoriteEntity = null;

try {
  Favorite = require('../models/Favorite');
  History = require('../models/History');
  Playlist = require('../models/Playlist');
  FavoriteEntity = require('../models/FavoriteEntity');
} catch (e) {
  // In-memory mode fallback
}

const { cacheWrap, redisDel } = require('../config/redis.connection');
const { enqueueLibraryEvent } = require('./libraryQueue');

// In-Memory store for zero disk persistence / when database is offline
const memoryFavorites = new Map(); // userId -> Array of favorite objects
const memoryHistory = new Map();   // userId -> Array of history objects
const memoryPlaylists = new Map(); // userId -> Array of playlist objects
const memoryEntities = new Map();  // `${userId}:${itemType}` -> Array of entity objects

/**
 * Fetch all favorites for a user (Redis cached 5m)
 */
async function getFavorites(userId) {
  return cacheWrap(`user:favs:${userId}`, 300, async () => {
    try {
      if (Favorite && Favorite.db && Favorite.db.readyState === 1) {
        const favorites = await Favorite.find({ userId }).sort({ createdAt: -1 }).lean();
        return favorites;
      }
    } catch (err) {
      // fallback to in-memory
    }
    return memoryFavorites.get(userId) || [];
  });
}

/**
 * Toggle a track in user favorites (add if missing, remove if present)
 */
async function toggleFavorite(userId, trackData) {
  const { songId, videoId, title, artist, album, cover, duration, durationSecs, palette } = trackData;

  try {
    if (Favorite && Favorite.db && Favorite.db.readyState === 1) {
      const existing = await Favorite.findOne({ userId, songId });
      if (existing) {
        await Favorite.deleteOne({ _id: existing._id });
        await redisDel(`user:favs:${userId}`);
        enqueueLibraryEvent('LINK_SONG', userId, { songId, added: false, favoriteObjectId: existing._id });
        return { favorited: false, message: 'Removed from favorites' };
      }

      const newFav = new Favorite({
        userId,
        songId,
        videoId: videoId || songId,
        title,
        artist: artist || 'Unknown Artist',
        album: album || '',
        cover: cover || '',
        duration: duration || '3:00',
        durationSecs: durationSecs || 180,
        palette: palette || [],
      });
      await newFav.save();
      await redisDel(`user:favs:${userId}`);
      enqueueLibraryEvent('LINK_SONG', userId, { songId, added: true, favoriteObjectId: newFav._id });
      return { favorited: true, message: 'Added to favorites', favorite: newFav };
    }
  } catch (err) {
    // fallback to in-memory
  }

  let list = memoryFavorites.get(userId) || [];
  const existingIdx = list.findIndex(f => f.songId === songId);
  if (existingIdx !== -1) {
    list.splice(existingIdx, 1);
    memoryFavorites.set(userId, list);
    return { favorited: false, message: 'Removed from favorites' };
  }

  const newFav = {
    _id: `fav-${Date.now()}`,
    userId,
    songId,
    videoId: videoId || songId,
    title,
    artist: artist || 'Unknown Artist',
    album: album || '',
    cover: cover || '',
    duration: duration || '3:00',
    durationSecs: durationSecs || 180,
    palette: palette || [],
    createdAt: new Date(),
  };
  list.unshift(newFav);
  memoryFavorites.set(userId, list);
  return { favorited: true, message: 'Added to favorites', favorite: newFav };
}

/**
 * Fetch recently played history (up to 50 tracks)
 */
async function getHistory(userId) {
  try {
    if (History && History.db && History.db.readyState === 1) {
      const history = await History.find({ userId }).sort({ playedAt: -1 }).limit(50);
      return history;
    }
  } catch (err) {
    // fallback
  }
  const hist = memoryHistory.get(userId) || [];
  return hist.slice(0, 50);
}

/**
 * Log a track into recently played history
 */
async function addHistory(userId, trackData) {
  const { songId, videoId, title, artist, album, cover, durationSecs } = trackData;

  try {
    if (History && History.db && History.db.readyState === 1) {
      const record = new History({
        userId,
        songId,
        videoId: videoId || songId,
        title,
        artist: artist || 'Unknown Artist',
        album: album || '',
        cover: cover || '',
        durationSecs: durationSecs || 0,
        playedAt: new Date(),
      });
      await record.save();
      return record;
    }
  } catch (err) {
    // fallback
  }

  let hist = memoryHistory.get(userId) || [];
  const record = {
    _id: `hist-${Date.now()}`,
    userId,
    songId,
    videoId: videoId || songId,
    title,
    artist: artist || 'Unknown Artist',
    album: album || '',
    cover: cover || '',
    durationSecs: durationSecs || 0,
    playedAt: new Date(),
  };
  hist.unshift(record);
  if (hist.length > 100) hist = hist.slice(0, 100);
  memoryHistory.set(userId, hist);
  return record;
}

/**
 * Fetch all custom playlists for a user
 */
async function getPlaylists(userId) {
  try {
    if (Playlist && Playlist.db && Playlist.db.readyState === 1) {
      const playlists = await Playlist.find({ userId }).sort({ updatedAt: -1 });
      return playlists;
    }
  } catch (err) {
    // fallback
  }
  return memoryPlaylists.get(userId) || [];
}

/**
 * Create a new custom playlist
 */
async function createPlaylist(userId, { name, description, cover, tracks }) {
  try {
    if (Playlist && Playlist.db && Playlist.db.readyState === 1) {
      const pl = new Playlist({
        userId,
        title: name,
        name: name,
        description: description || '',
        cover: cover || '/art/covers/cream-mw2.jpg',
        tracks: tracks || [],
      });
      await pl.save();
      return pl;
    }
  } catch (err) {
    // fallback
  }

  let plList = memoryPlaylists.get(userId) || [];
  const pl = {
    _id: `pl-${Date.now()}`,
    userId,
    name,
    title: name,
    description: description || '',
    cover: cover || '/art/covers/cream-mw2.jpg',
    tracks: tracks || [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  plList.unshift(pl);
  memoryPlaylists.set(userId, plList);
  return pl;
}

/**
 * Delete a custom playlist
 */
async function deletePlaylist(userId, playlistId) {
  try {
    if (Playlist && Playlist.db && Playlist.db.readyState === 1) {
      await Playlist.deleteOne({ _id: playlistId, userId });
      return true;
    }
  } catch (err) {
    // fallback
  }

  let plList = memoryPlaylists.get(userId) || [];
  plList = plList.filter((p) => p._id !== playlistId);
  memoryPlaylists.set(userId, plList);
  return true;
}

/**
 * Add a track to custom playlist
 */
async function addTrackToPlaylist(userId, playlistId, track) {
  try {
    if (Playlist && Playlist.db && Playlist.db.readyState === 1) {
      const pl = await Playlist.findOne({ _id: playlistId, userId });
      if (!pl) return null;
      pl.tracks.push(track);
      pl.updatedAt = new Date();
      await pl.save();
      return pl;
    }
  } catch (err) {
    // fallback
  }

  let plList = memoryPlaylists.get(userId) || [];
  const pl = plList.find((p) => p._id === playlistId);
  if (!pl) return null;
  if (!Array.isArray(pl.tracks)) pl.tracks = [];
  pl.tracks.push(track);
  pl.updatedAt = new Date();
  memoryPlaylists.set(userId, plList);
  return pl;
}

/**
 * Remove a track from custom playlist
 */
async function removeTrackFromPlaylist(userId, playlistId, songId) {
  try {
    if (Playlist && Playlist.db && Playlist.db.readyState === 1) {
      const pl = await Playlist.findOne({ _id: playlistId, userId });
      if (!pl) return null;
      pl.tracks = pl.tracks.filter(
        (t) => (t.id || t.songId || t.videoId) !== songId
      );
      pl.updatedAt = new Date();
      await pl.save();
      return pl;
    }
  } catch (err) {
    // fallback
  }

  let plList = memoryPlaylists.get(userId) || [];
  const pl = plList.find((p) => p._id === playlistId);
  if (!pl) return null;
  if (Array.isArray(pl.tracks)) {
    pl.tracks = pl.tracks.filter(
      (t) => (t.id || t.songId || t.videoId) !== songId
    );
  }
  pl.updatedAt = new Date();
  memoryPlaylists.set(userId, plList);
  return pl;
}

/**
 * Fetch liked artists or albums for a user (Redis cached 5m)
 */
async function getFavoriteEntities(userId, itemType) {
  return cacheWrap(`user:fav:${itemType}:${userId}`, 300, async () => {
    try {
      if (FavoriteEntity && FavoriteEntity.db && FavoriteEntity.db.readyState === 1) {
        return await FavoriteEntity.find({ userId, itemType }).sort({ createdAt: -1 }).lean();
      }
    } catch (err) {
      // fallback
    }
    return memoryEntities.get(`${userId}:${itemType}`) || [];
  });
}

/**
 * Toggle liked artist or album + invalidate Redis + enqueue async link event
 */
async function toggleFavoriteEntity(userId, itemType, entityData) {
  const itemId = entityData.itemId || entityData.artistId || entityData.albumId || entityData.id;
  const title = entityData.title || entityData.name || 'Untitled';
  const subtitle = entityData.subtitle || entityData.artist || entityData.subscribers || '';
  const cover = entityData.cover || entityData.thumbnail || '';

  try {
    if (FavoriteEntity && FavoriteEntity.db && FavoriteEntity.db.readyState === 1) {
      const existing = await FavoriteEntity.findOne({ userId, itemType, itemId });
      if (existing) {
        await FavoriteEntity.deleteOne({ _id: existing._id });
        await redisDel(`user:fav:${itemType}:${userId}`);
        enqueueLibraryEvent(itemType === 'artist' ? 'LINK_ARTIST' : 'LINK_ALBUM', userId, { itemId, added: false });
        return { favorited: false, message: `Removed ${itemType} from library` };
      }

      const doc = new FavoriteEntity({ userId, itemType, itemId, title, subtitle, cover });
      await doc.save();
      await redisDel(`user:fav:${itemType}:${userId}`);
      enqueueLibraryEvent(itemType === 'artist' ? 'LINK_ARTIST' : 'LINK_ALBUM', userId, { itemId, title, added: true });
      return { favorited: true, message: `Saved ${itemType} to library`, item: doc };
    }
  } catch (err) {
    // fallback
  }

  const key = `${userId}:${itemType}`;
  const list = memoryEntities.get(key) || [];
  const idx = list.findIndex((e) => e.itemId === itemId);
  if (idx !== -1) {
    list.splice(idx, 1);
    memoryEntities.set(key, list);
    await redisDel(`user:fav:${itemType}:${userId}`);
    enqueueLibraryEvent(itemType === 'artist' ? 'LINK_ARTIST' : 'LINK_ALBUM', userId, { itemId, added: false });
    return { favorited: false, message: `Removed ${itemType} from library` };
  }

  const doc = { _id: `${itemType}-${Date.now()}`, userId, itemType, itemId, title, subtitle, cover, createdAt: new Date() };
  list.unshift(doc);
  memoryEntities.set(key, list);
  await redisDel(`user:fav:${itemType}:${userId}`);
  enqueueLibraryEvent(itemType === 'artist' ? 'LINK_ARTIST' : 'LINK_ALBUM', userId, { itemId, title, added: true });
  return { favorited: true, message: `Saved ${itemType} to library`, item: doc };
}

module.exports = {
  getFavorites,
  toggleFavorite,
  getFavoriteEntities,
  toggleFavoriteEntity,
  getHistory,
  addHistory,
  getPlaylists,
  createPlaylist,
  deletePlaylist,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
};
