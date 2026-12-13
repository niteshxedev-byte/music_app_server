const mongoose = require('mongoose');

const HistorySchema = new mongoose.Schema({
  userId: { type: String, required: true, default: 'default-user', index: true },
  songId: { type: String, required: true },
  videoId: { type: String, default: '' },
  title: { type: String, required: true },
  artist: { type: String, required: true },
  album: { type: String, default: '' },
  cover: { type: String, default: '' },
  durationSecs: { type: Number, default: 0 },
  playedAt: { type: Date, default: Date.now },
});

HistorySchema.index({ userId: 1, playedAt: -1 });

module.exports = mongoose.model('History', HistorySchema);

