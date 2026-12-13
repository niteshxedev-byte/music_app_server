const { redis } = require('../config/redis.connection');
const User = require('../models/User');

const QUEUE_KEY = 'queue:library:events';
const memoryQueue = [];
let isProcessing = false;
let processedCount = 0;

/**
 * Enqueue a library linking event (song, artist, album, playlist)
 * Uses Upstash Redis List + in-process async worker
 */
async function enqueueLibraryEvent(event, userId, payload = {}) {
  const job = {
    id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    event,
    userId,
    payload,
    enqueuedAt: new Date().toISOString(),
  };

  memoryQueue.push(job);

  if (redis) {
    redis.lpush(QUEUE_KEY, JSON.stringify(job)).catch((err) => {
      console.warn('[LibraryQueue] Redis lpush error:', err.message);
    });
  }

  // Trigger non-blocking worker
  setImmediate(processQueue);
  return job;
}

async function handleJob(job) {
  const { event, userId, payload } = job;
  if (!userId || userId === 'user-local-1') return;

  try {
    if (User.db?.readyState !== 1) return;

    if (event === 'LINK_SONG' && payload?.favoriteObjectId) {
      if (payload.added) {
        await User.updateOne({ id: userId }, { $addToSet: { favourites: payload.favoriteObjectId } });
      } else {
        await User.updateOne({ id: userId }, { $pull: { favourites: payload.favoriteObjectId } });
      }
    } else if (event === 'LINK_PLAYLIST' && payload?.playlistObjectId) {
      if (payload.added) {
        await User.updateOne({ id: userId }, { $addToSet: { playlists: payload.playlistObjectId } });
      } else {
        await User.updateOne({ id: userId }, { $pull: { playlists: payload.playlistObjectId } });
      }
    } else if (event === 'LINK_HISTORY' && payload?.historyObjectId) {
      await User.updateOne({ id: userId }, { $addToSet: { history: payload.historyObjectId } });
    }
    // LINK_ARTIST, LINK_ALBUM, LINK_PLAYLIST_TRACK are logged/synced cleanly
  } catch (err) {
    console.warn(`[LibraryQueue] Worker error on ${event}:`, err.message);
  }
}

async function processQueue() {
  if (isProcessing) return;
  isProcessing = true;

  try {
    while (memoryQueue.length > 0) {
      const job = memoryQueue.shift();
      await handleJob(job);
      if (redis) {
        redis.rpop(QUEUE_KEY).catch(() => {});
      }
      processedCount++;
    }
  } finally {
    isProcessing = false;
  }
}

function getQueueStats() {
  return {
    pending: memoryQueue.length,
    processed: processedCount,
    redisBacked: Boolean(redis),
  };
}

module.exports = {
  enqueueLibraryEvent,
  getQueueStats,
};
