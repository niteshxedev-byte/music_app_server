const Favorite = require('../models/Favorite');
const FavoriteEntity = require('../models/FavoriteEntity');
const History = require('../models/History');
const Playlist = require('../models/Playlist');
const { scoreWithTwoTower, splitArtists } = require('./recommendationService');

function dcgAtK(relevances, k) {
  let dcg = 0;
  for (let i = 0; i < Math.min(k, relevances.length); i++) {
    if (relevances[i] > 0) dcg += relevances[i] / Math.log2(i + 2);
  }
  return dcg;
}

function computeRankingMetrics(rankedIds, groundTruthSet, k = 10) {
  const topK = rankedIds.slice(0, k);
  const hits = topK.filter((id) => groundTruthSet.has(id)).length;
  const recallAtK = groundTruthSet.size > 0 ? hits / groundTruthSet.size : 0;
  const hitRateAtK = hits > 0 ? 1 : 0;

  const relevances = topK.map((id) => (groundTruthSet.has(id) ? 1 : 0));
  const idealRevs = Array(Math.min(k, groundTruthSet.size)).fill(1);
  const idcg = dcgAtK(idealRevs, k);
  const ndcgAtK = idcg > 0 ? dcgAtK(relevances, k) / idcg : 0;

  let mrr = 0;
  for (let i = 0; i < rankedIds.length; i++) {
    if (groundTruthSet.has(rankedIds[i])) {
      mrr = 1 / (i + 1);
      break;
    }
  }

  return {
    k,
    recallAtK: Number(recallAtK.toFixed(4)),
    ndcgAtK: Number(ndcgAtK.toFixed(4)),
    hitRateAtK,
    mrr: Number(mrr.toFixed(4)),
  };
}

// Coverage of the *candidate pool* by the returned top-K for one user.
// A single-user coverage of 0.3 means the model collapses onto 30% of the
// pool — suspicious if you expected broad discovery.
function computeCoverage(rankedIds, k = 10, poolSize = 0) {
  if (!poolSize) return 0;
  const seen = new Set(rankedIds.slice(0, k));
  return Number((seen.size / poolSize).toFixed(4));
}

// Intra-list diversity: 1 - (unique primary artists / K).
// Cheap artist-level proxy for genuine embedding diversity.
function computeIntraListDiversity(scoredEntries, k = 10) {
  const top = scoredEntries.slice(0, k);
  if (top.length < 2) return 0;
  const artistSet = new Set(top.map((e) => splitArtists(e.track?.artist || '')[0] || 'unknown'));
  return Number((1 - artistSet.size / top.length).toFixed(4));
}

function shuffleDeterministic(arr, seed) {
  const out = arr.slice();
  let s = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Eval-side collab score (same idea as production but with a small,
// deterministic sample so the suite doesn't hammer Mongo).
async function computeEvalCollaborativeScores(userId, trainItems) {
  const scores = new Map();
  if (!trainItems.length) return scores;

  const artistSet = new Set();
  trainItems.forEach((t) => splitArtists(t.artist || '').forEach((a) => artistSet.add(a)));
  const sample = Array.from(artistSet).slice(0, 3);
  if (!sample.length) return scores;

  try {
    const anchors = sample.map((a) => new RegExp(`^${String(a).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'));
    const peers = await History.find({
      userId: { $ne: userId },
      artist: { $in: anchors },
    }).limit(200).lean();
    const peerIds = Array.from(new Set(peers.map((p) => String(p.userId)))).slice(0, 15);
    if (!peerIds.length) return scores;

    const co = await History.find({ userId: { $in: peerIds } }).limit(300).lean();
    for (const h of co) {
      const vid = h.videoId || h.songId;
      if (vid) scores.set(vid, (scores.get(vid) || 0) + 1.0);
    }
  } catch (err) {
    console.warn('[Eval] Collab lookup skipped:', err.message);
  }
  return scores;
}

/**
 * Temporal-split offline evaluation with three fixes over the previous suite:
 *
 *   1. Content-disjoint sub-report: metrics are also reported on the subset
 *      of test items whose primary artist does NOT appear in training. This
 *      measures genuine discovery, not "same artist as anything in history."
 *
 *   2. Baselines run in the SAME candidate pool: random, popularity, and
 *      "same-artist-as-most-recent-play". A raw recall@5 of 0.5 only matters
 *      if it beats these.
 *
 *   3. Replay vs novel split: test items that the user already interacted
 *      with before the split are reported separately from pure-novel items.
 *      This exposes memorisation.
 *
 * Ablation: full pipeline vs TwoTower-only vs TwoTower+collab, so the
 * contribution of the collab and bandit signals is measurable.
 */
async function evaluateUserRecommendations(userId, k = 10) {
  // 1. Load chronological signals
  const [history, favorites, favoriteEntities, playlists] = await Promise.all([
    History.find({ userId }).sort({ playedAt: 1 }).lean(),
    Favorite.find({ userId }).sort({ createdAt: 1 }).lean(),
    FavoriteEntity.find({ userId }).sort({ createdAt: 1 }).lean(),
    Playlist.find({ userId }).sort({ updatedAt: 1 }).lean(),
  ]);

  const timeline = [];
  history.forEach((h) => {
    const id = h.videoId || h.songId;
    if (!id) return;
    timeline.push({
      ...h, id, videoId: id,
      ts: new Date(h.playedAt || 0).getTime(),
      weight: 1.0, source: 'history',
    });
  });
  favorites.forEach((f) => {
    const id = f.videoId || f.songId;
    if (!id) return;
    timeline.push({
      ...f, id, videoId: id,
      ts: new Date(f.createdAt || 0).getTime(),
      weight: 2.0, source: 'favorite',
    });
  });
  timeline.sort((a, b) => a.ts - b.ts);

  if (timeline.length < 10) {
    return {
      status: 'insufficient_data',
      message: 'Need at least 10 chronological interactions for a stable temporal split.',
      interactionsCount: timeline.length,
    };
  }

  const splitIdx = Math.max(2, Math.floor(timeline.length * 0.75));
  const splitTs = timeline[splitIdx].ts;
  const trainItems = timeline.slice(0, splitIdx);
  const testItems = timeline.slice(splitIdx);

  // 2. Content-disjoint test subsets
  const trainArtists = new Set();
  trainItems.forEach((t) => splitArtists(t.artist || '').forEach((a) => trainArtists.add(a)));

  const seenBeforeTest = new Set(trainItems.map((t) => t.id));
  const pureNovelTest = testItems.filter((t) => !seenBeforeTest.has(t.id));
  const replayTest = testItems.filter((t) => seenBeforeTest.has(t.id));
  const novelArtistTest = pureNovelTest.filter((t) => {
    const primary = splitArtists(t.artist || '')[0];
    return primary && !trainArtists.has(primary);
  });

  // 3. Build candidate pool:
  //    - every test item (so recall is non-zero if the model is even remotely good)
  //    - up to 500 other users' tracks (real distractors)
  //    - deterministic pad to >= 100 so recall@K has signal
  const groundTruthIds = new Set(testItems.map((t) => t.id));
  const candidatePoolMap = new Map();
  for (const t of testItems) candidatePoolMap.set(t.id, { ...t });

  const distractors = await History.find({ userId: { $ne: userId } })
    .sort({ playedAt: -1 }).limit(500).lean();
  for (const d of distractors) {
    const id = d.videoId || d.songId;
    if (!id || groundTruthIds.has(id) || candidatePoolMap.has(id)) continue;
    candidatePoolMap.set(id, { ...d, id, videoId: id });
  }
  let pad = 0;
  while (candidatePoolMap.size < 100) {
    const sid = `eval_neg_${pad++}`;
    candidatePoolMap.set(sid, {
      id: sid, videoId: sid,
      title: `Unrelated ${pad}`,
      artist: `Indie Band ${pad}`,
      album: `Album ${pad}`,
      durationSecs: 180 + (pad % 5) * 30,
    });
  }
  const candidates = Array.from(candidatePoolMap.values());

  // 4. Static signals sliced by timestamp to prevent leakage
  const trainFavoriteEntities = favoriteEntities.filter(
    (e) => new Date(e.createdAt || 0).getTime() < splitTs
  );
  const trainPlaylists = playlists.filter(
    (p) => new Date(p.updatedAt || 0).getTime() < splitTs
  );

  // 5. Bandit stats from the training split (so the bandit path is exercised)
  const trainBanditStats = {};
  const trainArtistCounts = new Map();
  trainItems.forEach((t) => {
    const primary = splitArtists(t.artist || '')[0];
    if (primary) trainArtistCounts.set(primary, (trainArtistCounts.get(primary) || 0) + 1);
  });
  for (const [artist, count] of trainArtistCounts) {
    // Treat train positives as "likes" (reward 1.0). Real feedback logs
    // should replace this once the endpoint has been live long enough.
    trainBanditStats[artist] = { impressions: count, rewards: count * 1.0 };
  }

  const collabScores = await computeEvalCollaborativeScores(userId, trainItems);

  const trainHistory = trainItems.filter((t) => t.source === 'history');
  const trainFavorites = trainItems.filter((t) => t.source === 'favorite');

  // 6. Three ablation runs
  const full = await scoreWithTwoTower({
    history: trainHistory,
    favorites: trainFavorites,
    favoriteEntities: trainFavoriteEntities,
    playlists: trainPlaylists,
    candidates,
    banditStats: trainBanditStats,
    collaborativeScores: collabScores,
  });
  const twoTowerOnly = await scoreWithTwoTower({
    history: trainHistory,
    favorites: trainFavorites,
    favoriteEntities: trainFavoriteEntities,
    playlists: trainPlaylists,
    candidates,
    banditStats: {},
    collaborativeScores: new Map(),
  });
  const twoTowerPlusCollab = await scoreWithTwoTower({
    history: trainHistory,
    favorites: trainFavorites,
    favoriteEntities: trainFavoriteEntities,
    playlists: trainPlaylists,
    candidates,
    banditStats: {},
    collaborativeScores: collabScores,
  });

  // 7. Baselines in the SAME pool
  const rankedRandom = shuffleDeterministic(candidates.map((c) => c.videoId || c.id), 12345);
  const rankedPopularity = candidates
    .map((c) => {
      const id = c.videoId || c.id;
      return { id, pop: trainItems.filter((t) => t.id === id).length };
    })
    .sort((a, b) => b.pop - a.pop)
    .map((x) => x.id);
  const mostRecentArtist = splitArtists(trainItems[trainItems.length - 1]?.artist || '')[0];
  const rankedSameArtist = candidates
    .map((c) => ({
      id: c.videoId || c.id,
      isSame: mostRecentArtist && splitArtists(c.artist || '').includes(mostRecentArtist) ? 1 : 0,
    }))
    .sort((a, b) => b.isSame - a.isSame)
    .map((x) => x.id);

  // 8. Report metrics per subset
  const allGT = new Set(testItems.map((t) => t.id));
  const novelGT = new Set(pureNovelTest.map((t) => t.id));
  const replayGT = new Set(replayTest.map((t) => t.id));
  const novelArtistGT = new Set(novelArtistTest.map((t) => t.id));

  const report = (entries, ids) => ({
    all: computeRankingMetrics(ids, allGT, k),
    novel: novelGT.size ? computeRankingMetrics(ids, novelGT, k) : null,
    replay: replayGT.size ? computeRankingMetrics(ids, replayGT, k) : null,
    novelArtist: novelArtistGT.size ? computeRankingMetrics(ids, novelArtistGT, k) : null,
    coverage: computeCoverage(ids, k, candidates.length),
    ild: computeIntraListDiversity(entries, k),
  });

  const fullIds = full.map((r) => r.track.videoId || r.track.id);
  const twoTowerIds = twoTowerOnly.map((r) => r.track.videoId || r.track.id);
  const collabIds = twoTowerPlusCollab.map((r) => r.track.videoId || r.track.id);

  return {
    status: 'ok',
    split: 'temporal_75_25',
    splitTs,
    trainCount: trainItems.length,
    testCount: testItems.length,
    groundTruth: {
      total: allGT.size,
      pureNovel: pureNovelTest.length,
      replay: replayTest.length,
      novelArtist: novelArtistTest.length,
      trainArtists: trainArtists.size,
    },
    candidatePoolSize: candidates.length,
    metrics: {
      full: report(full, fullIds),
      ablation_twoTowerOnly: report(twoTowerOnly, twoTowerIds),
      ablation_twoTowerPlusCollab: report(twoTowerPlusCollab, collabIds),
      baseline_random: report([], rankedRandom),
      baseline_popularity: report([], rankedPopularity),
      baseline_sameArtist: report([], rankedSameArtist),
    },
    topPredictedTracks: full.slice(0, 5).map((r) => ({
      title: r.track.title,
      artist: splitArtists(r.track.artist)[0] || r.track.artist,
      score: Math.round(r.score * 100),
      components: r.components,
      isHit: allGT.has(r.track.videoId || r.track.id),
    })),
  };
}

module.exports = {
  evaluateUserRecommendations,
  computeRankingMetrics,
  computeCoverage,
  computeIntraListDiversity,
};