const mongoose = require('mongoose');

const TrackSchema = new mongoose.Schema({
  videoId: { type: String, required: true },
  title: { type: String, required: true, default: 'Unknown Track' },
  artist: { type: String, required: true, default: 'Unknown Artist' },
  album: { type: String, default: '' },
  thumbnailUrl: { type: String, default: '' },
  durationMs: { type: Number, default: 0 },
  fromAutoplay: { type: Boolean, default: false },
}, { _id: false });

const MemberSchema = new mongoose.Schema({
  memberId: { type: String, required: true },
  userId: { type: String, required: true },
  deviceId: { type: String, required: true },
  displayName: { type: String, required: true },
  avatarUrl: { type: String, default: null },
  token: { type: String, required: true },
  isHost: { type: Boolean, default: false },
  joinedAt: { type: Number, default: () => Date.now() },
  lastSeenAt: { type: Number, default: () => Date.now() },
  isConnected: { type: Boolean, default: true },
}, { _id: false });

const PlaybackSchema = new mongoose.Schema({
  track: { type: TrackSchema, default: null },
  isPlaying: { type: Boolean, default: false },
  positionMs: { type: Number, default: 0 },
  anchorMs: { type: Number, default: () => Date.now() },
  seq: { type: Number, default: 0 },
  queueIndex: { type: Number, default: -1 },
  queueSeq: { type: Number, default: 0 },
  updatedBy: { type: String, default: null },
  updatedAtMs: { type: Number, default: () => Date.now() },
  startedBy: { type: String, default: null },
  startedByName: { type: String, default: null },
  autoplayEnabled: { type: Boolean, default: true },
}, { _id: false });

const PartySchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, index: true },
  hostUserId: { type: String, required: true },
  hostDeviceId: { type: String, required: true },
  hostDisplayName: { type: String, required: true },
  hostOnlyControl: { type: Boolean, default: false },
  maxMembers: { type: Number, default: 5 },
  members: [MemberSchema],
  playback: { type: PlaybackSchema, default: () => ({}) },
  queue: [TrackSchema],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

PartySchema.pre('save', function (next) {
  this.updatedAt = new Date();
  if (typeof next === 'function') next();
});

module.exports = mongoose.model('Party', PartySchema);

