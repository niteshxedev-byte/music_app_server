const express = require('express');
const router = express.Router();
const musicController = require('../controllers/musicController');

// GET /api/music/explore - Curated catalog feed
router.get('/explore', musicController.getExplore);

// GET /api/music/search?q=:query - Fuzzy search across songs, artists, albums
router.get('/search', musicController.search);

// GET /api/music/artist/:id - Artist discography and top songs
router.get('/artist/:id', musicController.getArtist);

// GET /api/music/album/:id - Album detail view and tracklist
router.get('/album/:id', musicController.getAlbum);

// GET /api/music/home - Real-time home feed with quick picks
router.get('/home', musicController.getHome);

// GET /api/music/upnext/:videoId - Queue and autoplay recommendations
router.get('/upnext/:videoId', musicController.getUpNext);

// GET /api/music/suggestions?q=:query - Autocomplete predictions
router.get('/suggestions', musicController.getSuggestions);

// GET /api/music/lyrics - Synced lyrics
router.get('/lyrics', musicController.getLyrics);

// GET /api/music/prefetch/:videoId - Warm stream URL cache for instant playback
router.get('/prefetch/:videoId', musicController.prefetchTrack);

// GET /api/music/recommendations - TF.js Two-Tower + Bandit personalized recommendations
router.get('/recommendations', musicController.getRecommendations);
router.get('/recommendations/eval', musicController.evaluateRecommendations);
router.post('/recommendations/feedback', musicController.postRecommendationFeedback);

// GET /api/music/stream/:videoId - HTTP 206 Partial Content direct audio stream
router.get('/stream/:videoId', musicController.streamAudio);

module.exports = router;
