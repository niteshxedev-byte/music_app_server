const { Innertube, Log } = require('youtubei.js');

// Suppress noisy YouTube.js JIT parser warnings (e.g. TextBadge) in server logs
Log.setLevel(Log.Level.NONE);
const { generatePalette } = require('./paletteService');
const { getEnhancedArtistBio } = require('./aiBioService');
const { formatDuration } = require('../utils/timeUtils');
const { extractBestThumbnail } = require('../utils/mediaUtils');
const { cacheWrap } = require('../config/redis.connection');

let ytInstance = null;
let exploreCache = { data: null, expiresAt: 0 };
const EXPLORE_TTL_MS = 10 * 60 * 1000; // 10 minutes

const HERO_GRADIENTS = [
  'from-[#451A03] via-[#78350F] to-[#B45309]',
  'from-[#082F49] via-[#0C4A6E] to-[#0369A1]',
  'from-[#4C0519] via-[#881337] to-[#BE123C]',
  'from-[#2E1065] via-[#581C87] to-[#7E22CE]',
  'from-[#831843] via-[#BE185D] to-[#F43F5E]',
  'from-[#064E3B] via-[#047857] to-[#10B981]',
  'from-[#701A75] via-[#A21CAF] to-[#D946EF]',
  'from-[#3F6212] via-[#65A30D] to-[#84CC16]',
];

async function prewarmLiveTracks(trackIds = []) {
  if (!trackIds.length) return;
  console.log('[Innertube] Pre-warming stream cache for live explore tracks...');
  const { resolveStreamUrl } = require('./streamService');
  for (const id of trackIds.slice(0, 5)) {
    try {
      await resolveStreamUrl(id);
      console.log(`[Innertube] Stream cached: ${id}`);
    } catch (err) {
      console.warn(`[Innertube] Pre-warm failed for ${id}:`, err.message);
    }
  }
}

async function getInnertube() {
  if (!ytInstance) {
    ytInstance = await Innertube.create();
    console.log('[Innertube] Initialized YouTube client successfully');
  }
  return ytInstance;
}

// Search tracks, artists & albums on YouTube Music (L1 + Redis cached 30m)
async function searchMusic(query, limit = 20) {
  const key = `music:search:${String(query || '').trim().toLowerCase()}:${limit}`;
  return cacheWrap(key, 1800, async () => {
    const yt = await getInnertube();
  
  const [songRes, artistRes, albumRes] = await Promise.allSettled([
    yt.music.search(query, { type: 'song' }),
    yt.music.search(query, { type: 'artist' }),
    yt.music.search(query, { type: 'album' }),
  ]);

  let songs = [];
  if (songRes.status === 'fulfilled' && songRes.value) {
    const rawSongs = songRes.value.songs?.contents || songRes.value.contents || [];
    songs = rawSongs.slice(0, limit).map((s, index) => {
      const videoId = s.id || s.videoId || `search-${index}`;
      const title = s.title?.toString() || s.title || 'Unknown Title';
      const artist = s.artists?.map(a => a.name).join(', ') || s.author?.name || 'Unknown Artist';
      const album = s.album?.name || '';
      const durationSecs = s.duration?.seconds || 180;
      const thumbnail = extractBestThumbnail(s.thumbnails || s.thumbnail, videoId);

      return {
        id: videoId,
        videoId,
        title,
        artist,
        album,
        duration: formatDuration(durationSecs),
        durationSecs,
        cover: thumbnail,
        palette: generatePalette(`${title}-${artist}`),
        audioSrc: `/api/music/stream/${videoId}`,
      };
    });
  }

  let artists = [];
  if (artistRes.status === 'fulfilled' && artistRes.value) {
    const rawArtists = artistRes.value.artists?.contents || [];
    artists = rawArtists.slice(0, 10).map((a) => {
      const thumbnail = extractBestThumbnail(a.thumbnails || a.thumbnail, null);
      return {
        id: a.id,
        name: a.name || a.title || 'Unknown Artist',
        subscribers: a.subscribers || '',
        thumbnail,
        palette: generatePalette(a.name || 'Artist'),
      };
    });
  }

  let albums = [];
  if (albumRes.status === 'fulfilled' && albumRes.value) {
    const rawAlbums = albumRes.value.albums?.contents || albumRes.value.contents?.[0]?.contents || albumRes.value.contents || [];
    albums = rawAlbums.slice(0, 10).map((a) => {
      const title = a.title?.toString() || a.name || 'Untitled Album';
      const artist = a.author?.name || a.artists?.map(art => art.name).join(', ') || a.subtitle?.toString() || '';
      const year = a.year?.toString() || '';
      const thumbnail = extractBestThumbnail(a.thumbnail || a.thumbnails, null);
      return {
        id: a.id,
        title,
        artist,
        year,
        cover: thumbnail,
        palette: generatePalette(`${title}-${artist}`),
      };
    }).filter(a => a.id && a.title);
  }

  return {
    songs,
    artists,
    albums,
    top: artists[0] || albums[0] || songs[0] || null,
  };
  });
}

// Backward compatible searchTracks wrapper
async function searchTracks(query, limit = 20) {
  const { songs } = await searchMusic(query, limit);
  return songs;
}

// Get full Artist details from YouTube Music (L1 + Redis cached 1h)
async function getArtistDetails(artistId) {
  return cacheWrap(`music:artist:${artistId}`, 3600, async () => fetchArtistDetailsUncached(artistId));
}

async function fetchArtistDetailsUncached(artistId) {
  const yt = await getInnertube();
  const page = await yt.music.getArtist(artistId);

  const name = page.header?.title?.toString() || 'Artist';
  const description = page.header?.description?.toString() || null;
  const subscribers = page.header?.subscription_button?.subscriber_count?.toString() || null;

  // Find best high-res hero banner image (first thumbnail is largest 2880x1200)
  const headerThumbs = page.header?.thumbnail?.contents || page.header?.thumbnails || [];
  const heroImage = headerThumbs.length > 0 ? headerThumbs[0].url : null;

  // Extract Top Songs
  const topShelf = page.sections?.find(s => s.type === 'MusicShelf');
  const rawTopSongs = topShelf?.contents || [];
  const topSongs = rawTopSongs.slice(0, 15).map((s, idx) => {
    const videoId = s.id || s.videoId || `artist-song-${idx}`;
    const title = s.title?.toString() || 'Untitled Song';
    const artistNames = s.artists?.map(a => a.name).join(', ') || name;
    const albumName = s.album?.name || '';
    const durationText = s.duration?.text || (s.duration?.seconds ? formatDuration(s.duration.seconds) : '3:30');
    const durationSecs = s.duration?.seconds || 210;
    const thumbnail = extractBestThumbnail(s.thumbnail || s.thumbnails, videoId) || heroImage;

    return {
      id: videoId,
      videoId,
      title,
      artist: artistNames,
      album: albumName,
      duration: durationText,
      durationSecs,
      cover: thumbnail,
      rank: idx + 1,
      palette: generatePalette(`${title}-${artistNames}`),
      audioSrc: `/api/music/stream/${videoId}`,
    };
  });

  // Extract Albums / Releases from carousels
  const albumCarousels = page.sections?.filter(s => s.type === 'MusicCarouselShelf') || [];
  const albums = [];
  for (const shelf of albumCarousels) {
    for (const item of (shelf.contents || [])) {
      const albumTitle = item.title?.toString() || item.name?.toString();
      if (albumTitle) {
        const itemThumb = extractBestThumbnail(item.thumbnail || item.thumbnails, null);
        albums.push({
          id: item.id || `album-${albums.length}`,
          title: albumTitle,
          year: item.year?.toString() || item.subtitle?.toString() || '',
          cover: itemThumb || heroImage || '/art/covers/cream-mw2.jpg',
        });
      }
    }
  }

  // Enhance artist bio with Wikipedia + local Ollama editorial writer
  let enhancedBio = description;
  try {
    enhancedBio = await getEnhancedArtistBio(name, description);
  } catch (bioErr) {
    console.warn(`[Bio] Failed to enhance bio for ${name}:`, bioErr.message);
  }

  return {
    id: artistId,
    name,
    description: enhancedBio || description,
    heroImage: heroImage || (topSongs[0] ? topSongs[0].cover : '/art/covers/cream-mw2.jpg'),
    subscribers,
    topSongs,
    albums: albums.slice(0, 12),
    palette: generatePalette(name),
  };
}

// Get full Album or Playlist details from YouTube Music (L1 + Redis cached 1h)
async function getAlbumDetails(albumId) {
  return cacheWrap(`music:album:${albumId}`, 3600, async () => fetchAlbumDetailsUncached(albumId));
}

async function fetchAlbumDetailsUncached(albumId) {
  const yt = await getInnertube();
  let album = null;
  let isPlaylist = albumId.startsWith('VL') || albumId.startsWith('PL') || albumId.startsWith('RD');

  if (!isPlaylist) {
    try {
      album = await yt.music.getAlbum(albumId);
    } catch (err) {
      isPlaylist = true;
    }
  }

  if (isPlaylist) {
    album = await yt.music.getPlaylist(albumId);
  }

  const title = album.header?.title?.text || album.header?.title?.toString() || 'Untitled Collection';
  const artist = album.header?.strapline_text_one?.toString() || album.header?.author?.name || 'Various Artists';
  const subtitle = album.header?.subtitle?.text || album.header?.subtitle?.toString() || '';
  const yearMatch = subtitle.match(/\b(19\d{2}|20\d{2})\b/) || (album.header?.year?.toString() || '').match(/\b(19\d{2}|20\d{2})\b/);
  const year = yearMatch ? yearMatch[0] : (album.header?.year?.toString() || '');

  // Extract cover thumbnail (highest resolution)
  let cover = extractBestThumbnail(album.header?.thumbnail || album.header?.thumbnails, null);

  // Map tracks
  const rawTracks = album.contents || album.items || [];
  const tracks = rawTracks.map((t, idx) => {
    const videoId = t.id || t.videoId || null;
    const trackTitle = t.title?.toString() || `Track ${idx + 1}`;
    const trackArtists = t.artists?.map(a => a.name).join(', ') || artist;
    const durationText = t.duration?.text || t.fixed_columns?.[0]?.title?.text || '3:30';
    let durationSecs = t.duration?.seconds || 0;
    if (!durationSecs && durationText) {
      const parts = durationText.split(':').map(Number);
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        durationSecs = parts[0] * 60 + parts[1];
      } else if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
        durationSecs = parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
    }
    if (!durationSecs) durationSecs = 210;

    return {
      id: videoId || `album-track-${idx}`,
      videoId,
      title: trackTitle,
      artist: trackArtists,
      album: title,
      duration: durationText,
      durationSecs,
      trackNumber: idx + 1,
      cover,
      palette: generatePalette(`${trackTitle}-${trackArtists}`),
      audioSrc: videoId ? `/api/music/stream/${videoId}` : null,
    };
  });

  return {
    id: albumId,
    title,
    artist,
    year,
    cover,
    trackCount: tracks.length,
    tracks,
    palette: generatePalette(`${title}-${artist}`),
  };
}

// Get Up Next recommendations from YouTube Music
async function getUpNextTracks(videoId, limit = 20) {
  const yt = await getInnertube();
  try {
    const upNext = await yt.music.getUpNext(videoId);
    const rawItems = upNext.contents || [];
    return rawItems.slice(0, limit).map((t, idx) => {
      const vid = t.endpoint?.payload?.videoId || t.video_id || t.id || t.videoId;
      const title = t.title?.toString() || 'Untitled Track';
      const artist = t.artists?.map(a => a.name).join(', ') || t.subtitle?.toString() || 'Unknown Artist';
      const durationText = t.duration?.text || '3:30';
      const cover = extractBestThumbnail(t.thumbnail || t.thumbnails, vid);
      let durationSecs = t.duration?.seconds || 0;
      if (!durationSecs && durationText) {
        const parts = durationText.split(':').map(Number);
        if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) durationSecs = parts[0] * 60 + parts[1];
      }
      if (!durationSecs) durationSecs = 200;

      return {
        id: vid || `upnext-${idx}`,
        videoId: vid,
        title,
        artist,
        duration: durationText,
        durationSecs,
        cover,
        palette: generatePalette(`${title}-${artist}`),
        audioSrc: vid ? `/api/music/stream/${vid}` : null,
      };
    }).filter(t => t.videoId);
  } catch (err) {
    console.warn(`[UpNext] Failed to fetch up next for ${videoId}:`, err.message);
    return [];
  }
}

const INFINITE_DISCOVERY_TOPICS = [
  'Late Night R&B Hits',
  'Indie & Alternative Essentials',
  'Global Hip-Hop & Rap',
  'Electronic & Dance Anthems',
  'Acoustic & Chill Sessions',
  'Lo-Fi Beats & Focus',
  '90s & 2000s Throwbacks',
  'Soul, Funk & Groove',
  'Workout & High Energy',
  'Global Pop Chartbusters',
];

let homeFeedSession = {
  pages: new Map(),
  lastFeed: null,
  expiresAt: 0,
};

function mapFeedItem(item, idx) {
  const flex0 = item.flex_columns?.[0]?.title;
  const flex1 = item.flex_columns?.[1]?.title;
  const endpointName = item.endpoint?.name || item.title?.endpoint?.name || item.title?.runs?.[0]?.endpoint?.name;
  const payload =
    item.endpoint?.payload ||
    item.title?.endpoint?.payload ||
    item.title?.runs?.[0]?.endpoint?.payload ||
    flex0?.runs?.[0]?.endpoint?.payload ||
    {};

  const videoId =
    payload.videoId ||
    (endpointName === 'watchEndpoint' ? item.id : null) ||
    (item.type === 'MusicResponsiveListItem' ? item.id : null);
  const browseId = payload.browseId || (!videoId && item.id ? item.id : null);

  const title = item.title?.text || flex0?.text || item.title?.toString() || 'Music Selection';
  const artist =
    item.artists?.map((a) => a.name).join(', ') ||
    item.subtitle?.text?.split('•')?.[0]?.trim() ||
    flex1?.runs?.map((r) => r.text).filter((t) => t && t !== ' • ' && !t.includes('views'))[0] ||
    flex1?.text?.split('•')?.[0]?.trim() ||
    item.subtitle?.toString() ||
    'Artist';

  const cover = extractBestThumbnail(item.thumbnail || item.thumbnails, videoId);
  const durationSecs = item.duration?.seconds || 200;
  const durationText = item.duration?.text || item.fixed_columns?.[0]?.title?.text || formatDuration(durationSecs);

  if (videoId) {
    return {
      id: videoId,
      videoId,
      type: 'song',
      title,
      artist,
      duration: durationText,
      durationSecs,
      cover,
      palette: generatePalette(`${title}-${artist}`),
      audioSrc: `/api/music/stream/${videoId}`,
    };
  }

  if (browseId) {
    return {
      id: browseId,
      browseId,
      type: browseId.startsWith('VL') ? 'playlist' : 'album',
      title,
      artist,
      cover,
      palette: generatePalette(`${title}-${artist}`),
    };
  }

  return null;
}

function mapHomeSections(feed) {
  const sections = [];
  let quickPicks = [];

  for (const s of feed?.sections || []) {
    const title = s.header?.title?.text || s.title?.toString() || '';
    const rawContents = s.contents || [];
    if (!title || !rawContents.length) continue;

    const items = rawContents.slice(0, 16).map(mapFeedItem).filter(Boolean);
    if (!items.length) continue;

    if (title.toLowerCase().includes('quick') || title.toLowerCase().includes('song mixes')) {
      if (!quickPicks.length) {
        const playable = items.filter((i) => i.videoId);
        if (playable.length) {
          quickPicks = playable;
          continue;
        }
      }
    }

    sections.push({
      id: `section-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      title,
      items,
    });
  }

  return { quickPicks, sections };
}

// Get Paginated Home Feed (Quick picks + Infinite Sections) from YouTube Music
async function getHomeFeedData(page = 1, prefetchNext = true) {
  const pageNum = Math.max(1, Number(page) || 1);
  const yt = await getInnertube();

  if (Date.now() > homeFeedSession.expiresAt) {
    homeFeedSession = {
      pages: new Map(),
      lastFeed: null,
      expiresAt: Date.now() + EXPLORE_TTL_MS,
    };
  }

  const scheduleNextPrefetch = () => {
    if (prefetchNext && !homeFeedSession.pages.has(pageNum + 1)) {
      setTimeout(() => {
        getHomeFeedData(pageNum + 1, false).catch(() => {});
      }, 150);
    }
  };

  if (homeFeedSession.pages.has(pageNum)) {
    scheduleNextPrefetch();
    return homeFeedSession.pages.get(pageNum);
  }

  try {
    // Ensure page 1 is initialized
    if (!homeFeedSession.lastFeed) {
      const feed = await yt.music.getHomeFeed();
      const mapped = mapHomeSections(feed);
      const p1 = {
        page: 1,
        quickPicks: mapped.quickPicks,
        sections: mapped.sections,
        hasMore: true,
      };
      homeFeedSession.pages.set(1, p1);
      homeFeedSession.lastFeed = feed;
      if (pageNum === 1) {
        scheduleNextPrefetch();
        return p1;
      }
    }

    // Walk continuations up to pageNum if available
    while (homeFeedSession.pages.size < pageNum && homeFeedSession.lastFeed?.has_continuation) {
      const nextPageIdx = homeFeedSession.pages.size + 1;
      const nextFeed = await homeFeedSession.lastFeed.getContinuation();
      const mapped = mapHomeSections(nextFeed);
      const pageData = {
        page: nextPageIdx,
        quickPicks: [],
        sections: mapped.sections,
        hasMore: true,
      };
      homeFeedSession.pages.set(nextPageIdx, pageData);
      homeFeedSession.lastFeed = nextFeed;
    }

    if (homeFeedSession.pages.has(pageNum)) {
      scheduleNextPrefetch();
      return homeFeedSession.pages.get(pageNum);
    }

    // Never-ending fallback once YouTube HomeFeed continuations end: live topic discovery
    const topicIdx = (pageNum - 1) % INFINITE_DISCOVERY_TOPICS.length;
    const topic = INFINITE_DISCOVERY_TOPICS[topicIdx];
    const searchRes = await searchMusic(topic, 12);
    const items = [
      ...(searchRes.songs || []).slice(0, 8),
      ...(searchRes.albums || []).slice(0, 4).map((a) => ({ ...a, type: 'album' })),
    ];

    const generatedPage = {
      page: pageNum,
      quickPicks: [],
      sections: items.length
        ? [{ id: `discover-${pageNum}`, title: topic, items }]
        : [],
      hasMore: true,
    };
    homeFeedSession.pages.set(pageNum, generatedPage);
    scheduleNextPrefetch();
    return generatedPage;
  } catch (err) {
    console.warn(`[HomeFeed] Error fetching page ${pageNum}:`, err.message);
    return { page: pageNum, quickPicks: [], sections: [], hasMore: false };
  }
}

// Get Live Explore Feed (Hero, Trending Songs, New Albums) from YouTube Music (L1 + Redis cached 10m)
async function getExploreData() {
  return cacheWrap('music:explore', 600, async () => {
    const yt = await getInnertube();
  const explore = await yt.music.getExplore();
  const sections = explore?.sections || [];

  const findSection = (keyword) =>
    sections.find((s) =>
      (s.header?.title?.text || s.title?.toString() || '')
        .toLowerCase()
        .includes(keyword.toLowerCase())
    );

  const trendingSec = findSection('trending');
  const albumsSec = findSection('new albums');
  const videosSec = findSection('new music videos');

  const bestNewSongs = (trendingSec?.contents || [])
    .slice(0, 16)
    .map((item, idx) => {
      const flex0 = item.flex_columns?.[0]?.title;
      const flex1 = item.flex_columns?.[1]?.title;
      const vid =
        item.id ||
        flex0?.runs?.[0]?.endpoint?.payload?.videoId ||
        item.endpoint?.payload?.videoId;
      const title = flex0?.text || item.title?.toString() || 'Trending Track';
      const artist =
        flex1?.runs?.map((r) => r.text).filter((t) => t && t !== ' • ' && !t.includes('views'))[0] ||
        flex1?.text?.split('•')[0]?.trim() ||
        'Artist';
      const cover = extractBestThumbnail(item.thumbnail || item.thumbnails, vid);
      const durationSecs = item.duration?.seconds || 200;

      return {
        id: vid || `trending-${idx}`,
        videoId: vid,
        title,
        artist,
        duration: item.duration?.text || formatDuration(durationSecs),
        durationSecs,
        cover,
        explicit: Boolean(item.badges?.some((b) => b.label?.includes('Explicit'))),
        palette: generatePalette(`${title}-${artist}`),
        audioSrc: vid ? `/api/music/stream/${vid}` : null,
      };
    })
    .filter((t) => t.videoId);

  const heroSource = videosSec?.contents?.length ? videosSec.contents : (trendingSec?.contents || []);
  const hero = heroSource
    .slice(0, 8)
    .map((item, idx) => {
      const flex0 = item.flex_columns?.[0]?.title;
      const flex1 = item.flex_columns?.[1]?.title;
      const vid =
        item.id ||
        item.endpoint?.payload?.videoId ||
        flex0?.runs?.[0]?.endpoint?.payload?.videoId;
      const title = item.title?.text || flex0?.text || 'Featured Release';
      const subtitleRaw = item.subtitle?.text || flex1?.text || '';
      const artist = subtitleRaw.split('•')[0]?.trim() || 'Featured Artist';
      const cover = extractBestThumbnail(item.thumbnail || item.thumbnails, vid);
      const durationSecs = item.duration?.seconds || 210;

      return {
        id: `hero-${vid || idx}`,
        category: idx % 2 === 0 ? 'TRENDING NOW' : 'NEW RELEASE',
        title,
        subtitle: artist,
        caption: subtitleRaw,
        gradient: HERO_GRADIENTS[idx % HERO_GRADIENTS.length],
        titleColor: 'text-white',
        bgImage: cover,
        cover,
        tag: idx % 2 === 0 ? 'Trending' : 'New Release',
        videoId: vid,
        artist,
        durationSecs,
        palette: generatePalette(`${title}-${artist}`),
        audioSrc: vid ? `/api/music/stream/${vid}` : null,
      };
    })
    .filter((t) => t.videoId);

  const newThisWeek = (albumsSec?.contents || [])
    .slice(0, 12)
    .map((item, idx) => {
      const browseId =
        item.id ||
        item.endpoint?.payload?.browseId ||
        item.title?.endpoint?.payload?.browseId ||
        item.title?.runs?.[0]?.endpoint?.payload?.browseId;
      const title = item.title?.text || item.title?.toString() || 'New Release';
      const subtitleRaw = item.subtitle?.text || '';
      const artist = subtitleRaw.split('•').pop()?.trim() || subtitleRaw || 'Artist';
      const cover = extractBestThumbnail(item.thumbnail || item.thumbnails);

      return {
        id: browseId || `album-${idx}`,
        title,
        artist,
        cover,
        explicit: false,
        palette: generatePalette(`${title}-${artist}`),
      };
    })
    .filter((a) => a.id);

  const result = { hero, bestNewSongs, newThisWeek };
  if (hero.length || bestNewSongs.length || newThisWeek.length) {
    setTimeout(() => {
      prewarmLiveTracks(bestNewSongs.map((s) => s.videoId));
    }, 300);
  }
  return result;
  });
}

// Search suggestions
async function getSearchSuggestions(query) {
  try {
    const yt = await getInnertube();
    const suggestions = await yt.music.getSearchSuggestions(query);
    return suggestions.map(s => (typeof s === 'string' ? s : s.text || '')).filter(Boolean);
  } catch (err) {
    return [];
  }
}

module.exports = {
  getInnertube,
  searchTracks,
  searchMusic,
  getArtistDetails,
  getAlbumDetails,
  getUpNextTracks,
  getHomeFeedData,
  getExploreData,
  getSearchSuggestions,
  resolveStreamUrl: (vid, force) => require('./streamService').resolveStreamUrl(vid, force),
  evictStreamCache: (vid) => require('./streamService').evictStreamCache(vid),
};

