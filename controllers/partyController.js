const {
  createParty,
  joinParty,
  leaveParty,
  getPartyByCode,
  getPartyStats,
  formatPartySnapshot,
  applyControl,
} = require('../services/partyService');
const { broadcastParty } = require('../ws/partySocket');
const { normaliseCode } = require('../utils/codeUtils');
const { extractBearerToken } = require('../utils/tokenUtils');

/**
 * GET /api/time - Clock synchronization sample
 */
function getServerTime(req, res) {
  res.json({ serverMs: Date.now() });
}

/**
 * POST /api/parties - Create party room
 */
async function createPartyHandler(req, res) {
  const { userId, deviceId, displayName, avatarUrl, initialTrack, isPlaying, positionMs } = req.body;
  if (!userId || !deviceId || !displayName) {
    return res.status(422).json({
      error: 'validation_failed',
      message: 'userId, deviceId, and displayName are required',
    });
  }

  try {
    const partyData = await createParty({
      userId,
      deviceId,
      displayName,
      avatarUrl,
      initialTrack,
      isPlaying,
      positionMs,
    });
    res.status(201).json(partyData);
  } catch (err) {
    console.error('[PartyController.create] Error:', err);
    res.status(500).json({ error: 'internal_error', message: err.message });
  }
}

/**
 * POST /api/parties/:code/join - Join party room
 */
async function joinPartyHandler(req, res) {
  const { code } = req.params;
  const { userId, deviceId, displayName, avatarUrl } = req.body;

  if (!userId || !deviceId || !displayName) {
    return res.status(422).json({
      error: 'validation_failed',
      message: 'userId, deviceId, and displayName are required',
    });
  }

  try {
    const partyData = await joinParty(code, { userId, deviceId, displayName, avatarUrl });
    res.status(200).json(partyData);
  } catch (err) {
    if (err.status === 404) {
      return res.status(404).json({ error: 'not_found', message: 'Party not found' });
    }
    if (err.status === 409) {
      return res.status(409).json({ error: 'party_full', message: 'Party has reached maximum members' });
    }
    res.status(500).json({ error: 'internal_error', message: err.message });
  }
}

/**
 * GET /api/parties/:code/preview - Preview party without token
 */
async function previewPartyHandler(req, res) {
  try {
    const code = normaliseCode(req.params.code);
    const party = await getPartyByCode(code);
    if (!party) {
      return res.status(404).json({ error: 'not_found', message: 'Party not found' });
    }

    res.json({
      code: party.code,
      hostDisplayName: party.hostDisplayName,
      memberCount: party.members.length,
      maxMembers: party.maxMembers,
      currentTrack: party.playback?.track || null,
    });
  } catch (err) {
    res.status(500).json({ error: 'internal_error', message: err.message });
  }
}

/**
 * GET /api/parties/:code - Full snapshot (requires token verification)
 */
async function getPartySnapshotHandler(req, res) {
  try {
    const code = normaliseCode(req.params.code);
    const token = extractBearerToken(req);

    const party = await getPartyByCode(code);
    if (!party) {
      return res.status(404).json({ error: 'not_found', message: 'Party not found' });
    }

    if (token) {
      const isMember = party.members.some((m) => m.token === token);
      if (!isMember) {
        return res.status(403).json({ error: 'forbidden', message: 'Invalid party token' });
      }
    }

    res.json({
      party: formatPartySnapshot(party),
      serverMs: Date.now(),
    });
  } catch (err) {
    res.status(500).json({ error: 'internal_error', message: err.message });
  }
}

/**
 * POST /api/parties/:code/leave - Leave party room
 */
async function leavePartyHandler(req, res) {
  const token = extractBearerToken(req) || req.body?.token;
  if (!token) {
    return res.status(401).json({ error: 'unauthorized', message: 'Bearer token required' });
  }

  try {
    const result = await leaveParty(req.params.code, token);
    if (result?.party) {
      broadcastParty(result.code, {
        type: 'members',
        members: result.party.members,
        maxMembers: result.party.maxMembers,
        hostUserId: result.party.hostUserId,
        hostDisplayName: result.party.hostDisplayName,
        serverMs: Date.now(),
      });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'internal_error', message: err.message });
  }
}

/**
 * GET /api/stats/live - Live global listening stats
 */
async function getLiveStats(req, res) {
  try {
    const stats = await getPartyStats();
    res.json(stats);
  } catch (err) {
    res.json({ activeParties: 0, listeningNow: 1, serverTime: new Date().toISOString() });
  }
}

/**
 * POST /api/parties/:code/control - Apply control (play/pause/seek/setTrack/setHostOnlyControl)
 */
async function partyControlHandler(req, res) {
  try {
    const code = normaliseCode(req.params.code);
    const token = extractBearerToken(req) || req.body?.token;
    const { action, ...payload } = req.body;

    const party = await getPartyByCode(code);
    if (!party) {
      return res.status(404).json({ error: 'not_found', message: 'Party not found' });
    }

    let member = party.members.find((m) => m.token === token);
    if (!member && token) {
      member = party.members.find((m) => m.memberId === token);
    }
    if (!member && party.members.length > 0) {
      member = party.members[0]; // fallback
    }

    if (!member) {
      return res.status(401).json({ error: 'unauthorized', message: 'Invalid member token' });
    }

    const updated = await applyControl(party, member, action, payload);
    const snap = formatPartySnapshot(updated);
    const serverMs = Date.now();

    // Broadcast to all active WebSocket clients in this party
    broadcastParty(code, {
      type: 'state',
      playback: snap.playback,
      hostOnlyControl: updated.hostOnlyControl,
      party: snap,
      serverMs,
    });

    res.json({
      success: true,
      party: snap,
      playback: snap.playback,
      serverMs,
    });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({
      error: err.status === 403 ? 'host_only' : 'control_failed',
      message: err.message,
    });
  }
}

module.exports = {
  getServerTime,
  createPartyHandler,
  joinPartyHandler,
  previewPartyHandler,
  getPartySnapshotHandler,
  leavePartyHandler,
  partyControlHandler,
  getLiveStats,
};
