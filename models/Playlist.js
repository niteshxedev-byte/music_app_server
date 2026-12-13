const mongoose = require('mongoose');

const PlaylistTrackSchema = new mongoose.Schema({
  id: { type: String, required: true },
  videoId: { type: String, default: '' },
  title: { type: String, required: true },
  artist: { type: String, required: true },
  album: { type: String, default: '' },
  cover: { type: String, default: '' },
  duration: { type: String, default: '3:00' },
  durationSecs: { type: Number, default: 180 },
  palette: [{ type: String }],
}, { _id: false });

const PlaylistSchema = new mongoose.Schema({
  userId: { type: String, required: true, default: 'default-user', index: true },
  title: { type: String, required: true },
  description: { type: String, default: '' },
  cover: { type: String, default: '' },
  tracks: [PlaylistTrackSchema],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model('Playlist', PlaylistSchema);

