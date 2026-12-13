const express = require('express');
const router = express.Router();
const libraryController = require('../controllers/libraryController');

// Favorites (Songs, Artists, Albums)
router.get('/favorites', libraryController.getFavorites);
router.post('/favorites', libraryController.toggleFavorite);
router.get('/artists', libraryController.getFavoriteArtists);
router.post('/artists', libraryController.toggleFavoriteArtist);
router.get('/albums', libraryController.getFavoriteAlbums);
router.post('/albums', libraryController.toggleFavoriteAlbum);
router.get('/queue/stats', libraryController.getLibraryQueueStats);

// History
router.get('/history', libraryController.getHistory);
router.post('/history', libraryController.addHistory);

// Playlists CRUD
router.get('/playlists', libraryController.getPlaylists);
router.post('/playlists', libraryController.createPlaylist);
router.delete('/playlists/:id', libraryController.deletePlaylist);

// Playlist Tracks
router.post('/playlists/:id/tracks', libraryController.addTrackToPlaylist);
router.delete('/playlists/:id/tracks/:songId', libraryController.removeTrackFromPlaylist);

module.exports = router;
