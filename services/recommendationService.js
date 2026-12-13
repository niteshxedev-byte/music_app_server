const tf = require('@tensorflow/tfjs');
const Favorite = require('../models/Favorite');
const FavoriteEntity = require('../models/FavoriteEntity');
const History = require('../models/History');
const Playlist = require('../models/Playlist');
const innertubeService = require('./innertubeService');
const { redisGet, redisSet } = require('../config/redis.connection');

const INPUT_DIM = 128;
const EMBED_DIM = 32;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'with',
  'feat', 'ft', 'official', 'video', 'audio', 'lyrics', 'lyric', 'music',
  'remix', 'version', 'edit', 'live', 'from', 'by', 'at', 'is', 'my',
]);

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// FIX: filter stop words after splitting so "The"/"And" alone don't become fake artists.
function splitArtists(artistStr) {
  if (!artistStr || typeof artistStr !== 'string') return [];
  return artistStr
    .split(/,|&|\bfeat\.?\b|\bft\.?\b|\bx\b/i)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 1 && s !== 'unknown artist' && !STOP_WORDS.has(s));
}

function tokenizeTitle(title) {
  if (!title || typeof title !== 'string') return [];
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

function fnv1aHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// FIX: signed hashing. The sign bit MUST come from a bit position that is
// disjoint from the index bits. The old code used `h & 1` for the sign, and
// `h % 128` consumes bits 0-6 — so sign was a deterministic function of
// bucket parity. That defeated collision cancellation entirely.
// We use bit 16 for the sign, which is independent of the 7 low bits.
function addHashedToken(vec, token, weight) {
  const h = fnv1aHash(token);
  const idx = h % INPUT_DIM;
  const sign = ((h >>> 16) & 1) === 0 ? 1 : -1;
  vec[idx] += sign * weight;
}

function encodeTrackDense(item, weight = 1, targetVec = null) {
  const vec = targetVec || new Float32Array(INPUT_DIM);

  for (const artist of splitArtists(item.artist || item.subtitle)) {
    addHashedToken(vec, `art:${artist}`, 2.5 * weight);
    const padded = `_${artist}_`;
    for (let i = 0; i <= padded.length - 3; i++) {
      addHashedToken(vec, `tri:${padded.slice(i, i + 3)}`, 0.45 * weight);
    }
  }

  if (item.album && typeof item.album === 'string') {
    const alb = item.album.trim().toLowerCase();
    if (alb) addHashedToken(vec, `alb:${alb}`, 1.2 * weight);
  }

  for (const w of tokenizeTitle(item.title)) {
    addHashedToken(vec, `tok:${w}`, 0.9 * weight);
  }

  // FIX: only emit duration bucket when durationSecs is actually known.
  // Previously, every liked-artist / liked-album entry (which carries no
  // duration) was silently adding dur:mid at weight 0.35*2.6 = 0.91 into the
  // user vector — a bogus global "mid-length" bias.
  if (item.durationSecs != null && Number(item.durationSecs) > 0) {
    const secs = Number(item.durationSecs);
    const bucket = secs < 150 ? 'dur:short' : secs <= 260 ? 'dur:mid' : 'dur:long';
    addHashedToken(vec, bucket, 0.35 * weight);
  }

  return vec;
}

// FIX: deterministic, backend-independent projection.
// The old code built `tf.randomNormal(..., 42)` at request time, and did a
// 3-step "contrastive" SGD that had NO negatives — the loss was
// `-mean(cos(user, positive))`, whose global optimum is *all embeddings
// identical*. That is an anti-learning gradient. We remove the SGD entirely
// and use two fixed, seeded random projections (Random Kitchen Sinks).
// A real trained two-tower (with InfoNCE + in-batch negatives) should replace
// this offline; until then, honest random features > fake learning.

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildProjection(seed) {
  const rng = mulberry32(seed);
  const arr = new Float32Array(INPUT_DIM * EMBED_DIM);
  const scale = Math.sqrt(3) / Math.sqrt(INPUT_DIM); // uniform(-√3/√d, √3/√d), var = 1/d
  for (let i = 0; i < arr.length; i++) arr[i] = (rng() * 2 - 1) * scale;
  return arr;
}

// Separate matrices for the user and item towers (real two-tower shape).
const W_USER = buildProjection(42);
const W_ITEM = buildProjection(137);

/**
 * Implicit-feedback collaborative co-occurrence.
 *
 * FIX: (a) try the precomputed neighbor cache first (populated by an offline
 * batch job), (b) use anchored regexes so the artist lookup can hit an index,
 * (c) cap per-peer contributions so a single hyperactive user cannot dominate.
 */
async function computeCollaborativeScores(userId, topArtists) {
  const scores = new Map();
  if (!topArtists || topArtists.length === 0) return scores;

  try {
    // Preferred path: precomputed top-N neighbor list (offline job).
    let peerList = [];
    const cached = await redisGet(`recs:neighbors:${userId}`).catch(() => null);
    if (Array.isArray(cached) && cached.length > 0) {
      peerList = cached.slice(0, 20).map(String);
    } else {
      // Fallback: artist-overlap peers, anchored regex (index-friendly).
      const anchors = topArtists.slice(0, 3).map((a) => new RegExp(`^${escapeRegex(a)}$`, 'i'));
      const [peerHist, peerFavs] = await Promise.all([
        History.find({ userId: { $ne: userId }, artist: { $in: anchors } })
          .sort({ playedAt: -1 }).limit(80).lean(),
        Favorite.find({ userId: { $ne: userId }, artist: { $in: anchors } })
          .sort({ createdAt: -1 }).limit(80).lean(),
      ]);
      const peerSet = new Set();
      peerHist.forEach((h) => peerSet.add(String(h.userId)));
      peerFavs.forEach((f) => peerSet.add(String(f.userId)));
      peerList = Array.from(peerSet).slice(0, 15);
    }

    if (peerList.length === 0) return scores;

    const perPeerCap = 20;
    const [coHist, coFavs] = await Promise.all([
      History.find({ userId: { $in: peerList } }).limit(300).lean(),
      Favorite.find({ userId: { $in: peerList } }).limit(300).lean(),
    ]);

    const peerCounts = new Map();
    const bump = (uid) => {
      const c = peerCounts.get(uid) || 0;
      if (c >= perPeerCap) return false;
      peerCounts.set(uid, c + 1);
      return true;
    };
    for (const h of coHist) {
      const vid = h.videoId || h.songId;
      if (!vid || !bump(String(h.userId))) continue;
      scores.set(vid, (scores.get(vid) || 0) + 1.0);
    }
    for (const f of coFavs) {
      const vid = f.videoId || f.songId;
      if (!vid || !bump(String(f.userId))) continue;
      scores.set(vid, (scores.get(vid) || 0) + 2.0);
    }
  } catch (err) {
    console.warn('[Recommender] Collaborative lookup skipped:', err.message);
  }
  return scores;
}

/**
 * Two-Tower scoring + collaborative + UCB bandit.
 *
 * FIX: the per-request SGD is gone (see comment above). We return a `components`
 * object per candidate so offline weight sweeps and post-mortem debugging are
 * possible without re-running inference.
 */
async function scoreWithTwoTower({
  history = [],
  favorites = [],
  favoriteEntities = [],
  playlists = [],
  candidates = [],
  banditStats = {},
  collaborativeScores = new Map(),
}) {
  if (!candidates.length) return [];

  const userDense = new Float32Array(INPUT_DIM);

  history.forEach((h, idx) => {
    const decay = Math.exp(-0.045 * idx);
    encodeTrackDense(h, 1.2 * decay, userDense);
  });
  favorites.forEach((f) => encodeTrackDense(f, 2.2, userDense));
  favoriteEntities.forEach((ent) => {
    if (ent.itemType === 'artist') {
      encodeTrackDense({ artist: ent.title, title: '' }, 2.6, userDense);
    } else if (ent.itemType === 'album') {
      encodeTrackDense({ album: ent.title, artist: ent.subtitle || '', title: '' }, 1.8, userDense);
    }
  });
  playlists.forEach((pl) => {
    (pl.tracks || []).forEach((t) => encodeTrackDense(t, 1.8, userDense));
  });

  const candDenseFlat = new Float32Array(candidates.length * INPUT_DIM);
  candidates.forEach((c, row) => {
    candDenseFlat.set(encodeTrackDense(c, 1.0), row * INPUT_DIM);
  });

  const similarityScores = tf.tidy(() => {
    const userInput = tf.tensor2d(userDense, [1, INPUT_DIM]);
    const candInputs = tf.tensor2d(candDenseFlat, [candidates.length, INPUT_DIM]);
    const wU = tf.tensor2d(W_USER, [INPUT_DIM, EMBED_DIM]);
    const wI = tf.tensor2d(W_ITEM, [INPUT_DIM, EMBED_DIM]);

    const userEmb = tf.tanh(tf.matMul(userInput, wU));
    const userUnit = tf.div(userEmb, tf.maximum(tf.norm(userEmb, 'euclidean', 1, true), tf.scalar(1e-6)));

    const candEmb = tf.tanh(tf.matMul(candInputs, wI));
    const candUnit = tf.div(candEmb, tf.maximum(tf.norm(candEmb, 'euclidean', 1, true), tf.scalar(1e-6)));

    return tf.matMul(candUnit, userUnit, false, true).squeeze([1]).dataSync();
  });

  let totalBanditImps = 0;
  for (const st of Object.values(banditStats || {})) {
    totalBanditImps += Number(st?.impressions || 0);
  }

  return candidates
    .map((track, idx) => {
      const twoTowerSim = Math.max(0, Number(similarityScores[idx] || 0));
      const vid = track.videoId || track.id;
      const rawCollab = collaborativeScores.get(vid) || 0;
      const collabScore = rawCollab > 0 ? Math.min(1, Math.log1p(rawCollab) / 3) : 0;

      const primaryArtist = splitArtists(track.artist)[0] || 'unknown';
      const arm = banditStats?.[primaryArtist] || { impressions: 0, rewards: 0 };
      const imps = Number(arm.impressions || 0);
      const meanReward = imps > 0 ? Math.max(0, Math.min(1, arm.rewards / imps)) : 0.25;

      // FIX: UCB1-scale exploration bonus. The old `0.14 * sqrt(...)` produced
      // an effective contribution of ~0.02 after the 0.06 fusion weight — too
      // small to reorder candidates, so the bandit was decorative. `0.5 * sqrt`
      // with weight 0.08 yields ~0.10 for a fully unexplored arm, which is the
      // right magnitude to occasionally beat a mediocre 0.3-similarity track.
      const ucbExploration = 0.5 * Math.sqrt(Math.log(totalBanditImps + 2) / (1 + imps));

      // FIX: fusion weights rebalanced to de-emphasise the (now honest)
      // random-projection two-tower and give more room to collab + bandit.
      // Sweep these on the multi-user offline suite before trusting them.
      const finalScore =
        twoTowerSim * 0.62 +
        collabScore * 0.20 +
        meanReward * 0.10 +
        ucbExploration * 0.08;

      return {
        track,
        score: finalScore,
        components: { twoTowerSim, collabScore, meanReward, ucbExploration },
        isExploration: ucbExploration > 0.15 && twoTowerSim < 0.4,
      };
    })
    .sort((a, b) => b.score - a.score);
}

// Empirical position-bias propensity. A batch job should compute CTR(position)
// and cache it; this deterministic fallback is a standard power-law, clamped
// to [0.1, 1] so IPS doesn't explode for the rarely-shown tail positions.
function getPropensity(position) {
  const pos = Math.max(1, Math.min(50, Number(position) || 1));
  const raw = Math.pow(pos, -0.8);
  return Math.max(0.1, Math.min(1, raw));
}

/**
 * Record feedback for the contextual bandit.
 *
 * FIX: (a) accept `position` and apply inverse propensity weighting,
 * (b) retune reward magnitudes so plays don't saturate the mean,
 * (c) lower skips have a real effect over time (rawDelta -0.5 not -0.3).
 */
async function recordRecommendationFeedback(userId, { videoId, artist, action = 'play', position = 1 }) {
  const key = `recs:bandit:${userId}`;
  const stats = (await redisGet(key)) || {};
  const primaryArtist = splitArtists(artist)[0] || String(artist || 'unknown').toLowerCase();

  const rawDelta = action === 'like' ? 1.0 : action === 'skip' ? -0.5 : 0.1;
  const propensity = getPropensity(position);
  const weighted = Math.max(-2, Math.min(4, rawDelta / propensity));

  const cur = stats[primaryArtist] || { impressions: 0, rewards: 0 };
  cur.impressions += 1;
  cur.rewards += weighted;
  stats[primaryArtist] = cur;

  await redisSet(key, stats, 86400 * 7).catch(() => {});
  return { status: 'ok', artist: primaryArtist, videoId, stats: cur, propensity };
}

/**
 * Generate personalized music recommendations:
 *   - 128-dim dense signed-subword hashing
 *   - Two-Tower random projection (32-dim)
 *   - Playlist / artist co-occurrence collaborative signal
 *   - UCB contextual bandit with IPS-adjusted rewards
 */
async function getPersonalizedRecommendations(userId, limit = 20, forceRefresh = false) {
  const safeLimit = Math.min(40, Math.max(5, Number(limit) || 20));
  const cacheKey = `music:recs:${userId}:${safeLimit}`;

  if (!forceRefresh) {
    const cached = await redisGet(cacheKey);
    if (cached && Array.isArray(cached.recommendations)) {
      return { ...cached, cached: true };
    }
  }

  const [history, favorites, favoriteEntities, playlists, banditStats] = await Promise.all([
    History.find({ userId }).sort({ playedAt: -1 }).limit(60).lean(),
    Favorite.find({ userId }).sort({ createdAt: -1 }).limit(60).lean(),
    FavoriteEntity.find({ userId }).sort({ createdAt: -1 }).limit(40).lean(),
    Playlist.find({ userId }).sort({ updatedAt: -1 }).limit(20).lean(),
    redisGet(`recs:bandit:${userId}`).catch(() => ({})),
  ]);

  const artistAffinity = new Map();
  const knownTrackIds = new Set();
  const replayableIds = new Set();

  const recordArtistWeight = (artistStr, w) => {
    for (const a of splitArtists(artistStr)) {
      artistAffinity.set(a, (artistAffinity.get(a) || 0) + w);
    }
  };

  history.forEach((h, idx) => {
    recordArtistWeight(h.artist, 1.2 * Math.exp(-0.045 * idx));
    // FIX: exclude only the 10 most recent plays from re-recommendation;
    // mark 11-60 as "replayable" (they stay eligible, but get no bonus).
    // The old code was correct to only exclude top 10 but the design intent
    // ("fresh discoveries") requires we at least not re-surface them silently.
    if (idx < 10) {
      if (h.videoId) knownTrackIds.add(h.videoId);
      if (h.songId) knownTrackIds.add(h.songId);
    } else {
      if (h.videoId) replayableIds.add(h.videoId);
      if (h.songId) replayableIds.add(h.songId);
    }
  });
  favorites.forEach((f) => {
    recordArtistWeight(f.artist, 2.4);
    if (f.videoId) knownTrackIds.add(f.videoId);
    if (f.songId) knownTrackIds.add(f.songId);
  });
  favoriteEntities.forEach((ent) => {
    if (ent.itemType === 'artist' && ent.title) {
      const n = ent.title.trim().toLowerCase();
      artistAffinity.set(n, (artistAffinity.get(n) || 0) + 4.0);
    } else if (ent.itemType === 'album' && ent.subtitle) {
      recordArtistWeight(ent.subtitle, 2.2);
    }
  });
  playlists.forEach((pl) => {
    (pl.tracks || []).forEach((t) => {
      recordArtistWeight(t.artist, 1.8);
      if (t.videoId) knownTrackIds.add(t.videoId);
      if (t.id) knownTrackIds.add(t.id);
    });
  });

  const isColdStart =
    history.length === 0 && favorites.length === 0 &&
    favoriteEntities.length === 0 && playlists.length === 0;

  const topArtists = Array.from(artistAffinity.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name]) => name);

  const seedTrack = favorites[0] || history[0] || playlists[0]?.tracks?.[0] || null;
  const seedVideoId = seedTrack?.videoId || seedTrack?.songId || seedTrack?.id || null;

  const candidatePromises = [
    innertubeService.getExploreData().catch(() => null),
    computeCollaborativeScores(userId, topArtists),
  ];
  if (seedVideoId && /^[a-zA-Z0-9_-]{11}$/.test(seedVideoId)) {
    candidatePromises.push(innertubeService.getUpNextTracks(seedVideoId, 16).catch(() => []));
  }
  for (const artistName of topArtists) {
    candidatePromises.push(
      innertubeService.searchMusic(artistName, 12).then((r) => r?.songs || []).catch(() => [])
    );
  }

  const results = await Promise.all(candidatePromises);
  const exploreData = results[0];
  const collaborativeScores = results[1] instanceof Map ? results[1] : new Map();

  const rawCandidates = [];
  if (exploreData?.bestNewSongs?.length) rawCandidates.push(...exploreData.bestNewSongs);
  if (exploreData?.hero?.length) rawCandidates.push(...exploreData.hero);
  for (let i = 2; i < results.length; i++) {
    if (Array.isArray(results[i])) rawCandidates.push(...results[i]);
  }

  const candidateMap = new Map();
  for (const track of rawCandidates) {
    const vid = track?.videoId || track?.id;
    if (!vid || knownTrackIds.has(vid) || candidateMap.has(vid)) continue;
    candidateMap.set(vid, {
      id: vid,
      videoId: vid,
      title: track.title || 'Unknown Title',
      artist: track.artist || track.subtitle || 'Unknown Artist',
      album: track.album || '',
      duration: track.duration || '3:00',
      // FIX: preserve null when unknown so encodeTrackDense skips the bucket.
      durationSecs: track.durationSecs ?? null,
      cover: track.cover || track.bgImage || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
      palette: track.palette || ['#5A2518', '#7F361F', '#A84F2B', '#27120C'],
      audioSrc: `/api/music/stream/${vid}`,
    });
  }

  const candidates = Array.from(candidateMap.values());

  const scored = await scoreWithTwoTower({
    history,
    favorites,
    favoriteEntities,
    playlists,
    candidates,
    banditStats: banditStats || {},
    collaborativeScores,
  });

  const artistCount = new Map();
  const finalRecs = [];
  const exposeDebug = process.env.NODE_ENV !== 'production';

  for (const entry of scored) {
    if (finalRecs.length >= safeLimit) break;
    const primaryArtist = splitArtists(entry.track.artist)[0] || entry.track.artist.toLowerCase();
    const count = artistCount.get(primaryArtist) || 0;
    if (count >= 3) continue;
    artistCount.set(primaryArtist, count + 1);

    const matchedArtist = splitArtists(entry.track.artist).find((a) => artistAffinity.has(a));
    const reason = isColdStart
      ? 'Trending discovery'
      : entry.isExploration
      ? 'Fresh discovery outside your bubble'
      : matchedArtist
      ? `Because you listen to ${entry.track.artist.split(',')[0].trim()}`
      : playlists.length > 0
      ? 'Matches your playlists & history'
      : 'Based on your listening taste';

    finalRecs.push({
      ...entry.track,
      matchScore: Math.min(99, Math.round(entry.score * 100)),
      reason,
      // FIX: expose component scores in non-prod so you can tune fusion
      // weights against real logs and debug post-hoc.
      ...(exposeDebug ? { _debug: entry.components } : {}),
    });
  }

  const payload = {
    engine: 'tfjs-two-tower-bandit-v3',
    isColdStart,
    signals: {
      historyCount: history.length,
      likedSongsCount: favorites.length,
      likedArtistsCount: favoriteEntities.filter((e) => e.itemType === 'artist').length,
      likedAlbumsCount: favoriteEntities.filter((e) => e.itemType === 'album').length,
      playlistsCount: playlists.length,
      topArtists,
    },
    recommendations: finalRecs,
  };

  // FIX: cache even empty results (short TTL) so repeated cold-start hits
  // don't hammer Innertube.
  const ttl = finalRecs.length > 0 ? 600 : 60;
  await redisSet(cacheKey, payload, ttl).catch(() => {});

  return { ...payload, cached: false };
}

module.exports = {
  getPersonalizedRecommendations,
  recordRecommendationFeedback,
  scoreWithTwoTower,
  splitArtists,
};