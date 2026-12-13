const { Readable } = require('stream');
const { getInnertube } = require('./innertubeService');
const { redisGet, redisSet, redisDel } = require('../config/redis.connection');

const streamUrlCache = new Map(); // videoId -> { url, mimeType, itag, bitrate, contentLength, formats, expiresAt }

/**
 * Evict a cached stream URL or clear entire stream cache
 * @param {string|null} videoId 
 */
function evictStreamCache(videoId) {
  if (videoId) {
    streamUrlCache.delete(videoId);
    redisDel(`stream:url:${videoId}`).catch(() => {});
  } else {
    streamUrlCache.clear();
  }
}

/**
 * Resolve streaming URL using robust VISIONOS client with signature timestamp
 * Returns direct playable audio formats with automatic fallback candidate array
 * @param {string} videoId 
 * @param {boolean} forceRefresh 
 */
async function resolveStreamUrl(videoId, forceRefresh = false) {
  if (!forceRefresh) {
    const cached = streamUrlCache.get(videoId);
    if (cached && Date.now() < cached.expiresAt) {
      return cached;
    }
    const remote = await redisGet(`stream:url:${videoId}`);
    if (remote && Date.now() < remote.expiresAt) {
      streamUrlCache.set(videoId, remote);
      return remote;
    }
  }

  const yt = await getInnertube();
  const sigTimestamp = yt.session?.player?.signature_timestamp || 20767;

  try {
    const payload = {
      videoId,
      client: 'VISIONOS',
      playbackContext: {
        contentPlaybackContext: { signatureTimestamp: sigTimestamp },
      },
    };

    const res = await yt.actions.execute('/player', payload);
    const status = res.data?.playabilityStatus?.status;

    if (status === 'OK') {
      const adaptive = res.data?.streamingData?.adaptiveFormats || [];
      const audioFormats = adaptive.filter(f => f.mimeType && f.mimeType.startsWith('audio/') && f.url);

      if (audioFormats.length > 0) {
        // Preferred order: itag 251 (Opus WebM 160kbps, 48kHz studio fidelity),
        // itag 140 (AAC 128kbps, 44.1kHz), itag 250 (Opus 70kbps), itag 249 (Opus 50kbps), itag 139 (AAC 48kbps)
        const formatCandidates = [...audioFormats].sort((a, b) => {
          const score = (f) => {
            const bitrate = f.bitrate || f.averageBitrate || 0;
            if (f.itag === 251) return 10000000 + bitrate;
            if (f.itag === 140) return 5000000 + bitrate;
            if (f.itag === 250) return 2000000 + bitrate;
            if (f.itag === 249) return 1000000 + bitrate;
            if (f.itag === 139) return 100000 + bitrate;
            return bitrate;
          };
          return score(b) - score(a);
        });

        const best = formatCandidates[0];

        if (best && best.url) {
          const result = {
            url: best.url,
            mimeType: best.mimeType || 'audio/webm; codecs="opus"',
            itag: best.itag,
            bitrate: best.bitrate,
            contentLength: best.contentLength ? parseInt(best.contentLength, 10) : null,
            formats: formatCandidates.map(f => ({
              url: f.url,
              mimeType: f.mimeType || 'audio/webm; codecs="opus"',
              itag: f.itag,
              bitrate: f.bitrate,
              contentLength: f.contentLength ? parseInt(f.contentLength, 10) : null,
            })),
            expiresAt: Date.now() + 15 * 60 * 1000, // cache 15 min
          };
          streamUrlCache.set(videoId, result);
          redisSet(`stream:url:${videoId}`, result, 900).catch(() => {});
          return result;
        }
      }
    } else {
      console.warn(`[StreamResolver] PlayabilityStatus for ${videoId}:`, status, res.data?.playabilityStatus?.reason);
    }
  } catch (err) {
    console.warn(`[StreamResolver] VISIONOS attempt failed for ${videoId}:`, err.message);
  }

  return null;
}

/**
 * Handle HTTP 206 Partial Content range audio streaming with automatic format fallback
 * @param {import('express').Request} req 
 * @param {import('express').Response} res 
 */
async function pipeAudioStream(req, res) {
  const { videoId } = req.params;
  const rangeHeader = req.headers.range;

  try {
    let streamInfo = await resolveStreamUrl(videoId);
    if (!streamInfo || !streamInfo.url) {
      return res.status(404).json({ error: 'stream_not_found', message: `Could not resolve audio stream for ${videoId}` });
    }

    const headers = {};
    if (rangeHeader) {
      headers['Range'] = rangeHeader;
    }

    // Candidate formats array (best format first, followed by other valid audio itags)
    const candidates = [streamInfo, ...(streamInfo.formats || []).filter(f => f.url !== streamInfo.url)];
    let upstreamResponse = null;
    let chosenFormat = null;

    for (const candidate of candidates) {
      try {
        const resp = await fetch(candidate.url, { headers });
        if (resp.status === 200 || resp.status === 206) {
          upstreamResponse = resp;
          chosenFormat = candidate;
          break;
        } else if (resp.status === 403 || resp.status >= 400) {
          console.warn(`[AudioStream] Upstream returned status ${resp.status} for itag ${candidate.itag}`);
        }
      } catch (err) {
        console.warn(`[AudioStream] Candidate format fetch failed:`, err.message);
      }
    }

    // If all cached formats returned 403 / failed, force cache refresh and retry once
    if (!upstreamResponse) {
      console.warn(`[AudioStream] All cached formats failed for ${videoId}. Forcing cache refresh...`);
      evictStreamCache(videoId);
      streamInfo = await resolveStreamUrl(videoId, true);
      if (streamInfo && streamInfo.url) {
        const retryCandidates = [streamInfo, ...(streamInfo.formats || []).filter(f => f.url !== streamInfo.url)];
        for (const candidate of retryCandidates) {
          try {
            const resp = await fetch(candidate.url, { headers });
            if (resp.status === 200 || resp.status === 206) {
              upstreamResponse = resp;
              chosenFormat = candidate;
              break;
            }
          } catch (err) {
            console.warn(`[AudioStream] Retry format fetch failed:`, err.message);
          }
        }
      }
    }

    if (!upstreamResponse || !chosenFormat) {
      evictStreamCache(videoId);
      return res.status(502).json({ error: 'streaming_upstream_failed', message: 'Could not fetch playable audio stream from provider' });
    }

    res.status(upstreamResponse.status);

    const contentType = chosenFormat.mimeType || upstreamResponse.headers.get('content-type') || 'audio/webm; codecs="opus"';
    const contentRange = upstreamResponse.headers.get('content-range');
    const contentLength = upstreamResponse.headers.get('content-length');

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Cache-Control', 'public, max-age=1800');
    if (contentRange) res.setHeader('Content-Range', contentRange);
    if (contentLength) res.setHeader('Content-Length', contentLength);

    if (req.method === 'HEAD') {
      return res.end();
    }

    console.log(`[AudioStream] Streaming ${videoId} via itag ${chosenFormat.itag} (${Math.round((chosenFormat.bitrate || 0) / 1000)} kbps, ${contentType})`);

    const nodeStream = Readable.fromWeb(upstreamResponse.body);
    nodeStream.on('error', (err) => {
      if (!res.headersSent) res.status(500).end();
    });

    req.on('close', () => {
      nodeStream.destroy();
    });

    nodeStream.pipe(res);
  } catch (err) {
    evictStreamCache(videoId);
    console.error(`[AudioStream] Error streaming videoId ${videoId}:`, err.message);
    if (!res.headersSent) {
      res.status(502).json({ error: 'streaming_failed', message: err.message });
    }
  }
}

module.exports = {
  resolveStreamUrl,
  evictStreamCache,
  pipeAudioStream,
};
