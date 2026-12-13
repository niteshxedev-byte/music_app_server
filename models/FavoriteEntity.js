const mongoose = require('mongoose');

const FavoriteEntitySchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  itemType: { type: String, enum: ['artist', 'album'], required: true },
  itemId: { type: String, required: true },
  title: { type: String, required: true },
  subtitle: { type: String, default: '' },
  cover: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
});

FavoriteEntitySchema.index({ userId: 1, itemType: 1, itemId: 1 }, { unique: true });

module.exports = mongoose.model('FavoriteEntity', FavoriteEntitySchema);
