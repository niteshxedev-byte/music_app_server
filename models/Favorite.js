const mongoose = require('mongoose');

const FavoriteSchema = new mongoose.Schema({
  userId: { type: String, required: true, default: 'default-user', index: true },
  songId: { type: String, required: true },
  videoId: { type: String, default: '' },
  title: { type: String, required: true },
  artist: { type: String, required: true },
  album: { type: String, default: '' },
  cover: { type: String, default: '' },
  duration: { type: String, default: '3:00' },
  durationSecs: { type: Number, default: 180 },
  palette: [{ type: String }],
  createdAt: { type: Date, default: Date.now },
});

FavoriteSchema.index({ userId: 1, songId: 1 }, { unique: true });

module.exports = mongoose.model('Favorite', FavoriteSchema);

