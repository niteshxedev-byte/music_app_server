const crypto = require('crypto');
const Party = require('../models/Party');
const { generateCode, normaliseCode, generateToken } = require('../utils/codeUtils');
const { getPositionAt } = require('../utils/timeUtils');
const { PLAY_LEAD_MS } = require('../utils/constants');
const { cacheWrap } = require('../config/redis.connection');

// In-Memory party store for resilient offline/zero-DB execution
const memoryParties = new Map();

function isMongoConnected() {
  return Party && Party.db && Party.db.readyState === 1;
}

/**
 * Find party by 6-character room code
 */
async function getPartyByCode(codeRaw) {
  const code = normaliseCode(codeRaw);
  if (isMongoConnected()) {
    try {
      const p = await Party.findOne({ code });
      if (p) return p;
    } catch (e) {
      // fallback
    }
  }
  return memoryParties.get(code) || null;
}

/**
 * Get active listening and party stats (L1 + Redis cached 10s)
 */
async function getPartyStats() {
  return cacheWrap('stats:live', 10, async () => {
    if (isMongoConnected()) {
      try {
        const partiesCount = await Party.countDocuments({});
        const parties = await Party.find({}, 'members');
        const totalMembers = parties.reduce((acc, p) => acc + (p.members?.length || 0), 0);
        return {
          activeParties: partiesCount,
          listeningNow: totalMembers || 1,
          serverTime: new Date().toISOString(),
        };
      } catch (err) {
        // fallback
      }
    }

    const parties = Array.from(memoryParties.values());
    const totalMembers = parties.reduce((acc, p) => acc + (p.members?.length || 0), 0);
    return {
      activeParties: parties.length,
      listeningNow: totalMembers || 1,
      serverTime: new Date().toISOString(),
    };
  });
}

// Create new party
async function createParty({ userId, deviceId, displayName, avatarUrl, initialTrack, isPlaying = false, positionMs = 0 }) {
  let code = generateCode();
  // Ensure unique code
  let existing = await getPartyByCode(code);
  while (existing) {
    code = generateCode();
    existing = await getPartyByCode(code);
  }

  const memberId = crypto.randomUUID();
  const token = generateToken();
  const now = Date.now();

  const partyData = {
    code,
    hostUserId: userId,
    hostDeviceId: deviceId,
    hostDisplayName: displayName,
    hostOnlyControl: false,
    maxMembers: 5,
    members: [
      {
        memberId,
        userId,
        deviceId,
        displayName,
        avatarUrl: avatarUrl || null,
        token,
        isHost: true,
        joinedAt: now,
        lastSeenAt: now,
        isConnected: true,
      },
    ],
    playback: {
      track: initialTrack || null,
      isPlaying: Boolean(isPlaying && initialTrack),
      positionMs: Math.max(0, positionMs || 0),
      anchorMs: now + (isPlaying ? PLAY_LEAD_MS : 0),
      seq: 1,
      queueIndex: -1,
      queueSeq: 1,
      updatedBy: memberId,
      updatedAtMs: now,
      startedBy: memberId,
      startedByName: displayName,
      autoplayEnabled: true,
    },
    queue: [],
  };

  let party;
  if (isMongoConnected()) {
    try {
      party = new Party(partyData);
      await party.save();
    } catch (err) {
      // In-memory fallback
      party = {
        ...partyData,
        save: async function () {
          memoryParties.set(this.code, this);
          return this;
        },
      };
    }
  } else {
    party = {
      ...partyData,
      save: async function () {
        memoryParties.set(this.code, this);
        return this;
      },
    };
  }

  memoryParties.set(code, party);

  return {
    code,
    token,
    you: {
      memberId,
      userId,
      deviceId,
      displayName,
      avatarUrl: avatarUrl || null,
      isHost: true,
    },
    party: formatPartySnapshot(party),
  };
}

// Join existing party
async function joinParty(codeRaw, { userId, deviceId, displayName, avatarUrl }) {
  const code = normaliseCode(codeRaw);
  const party = await getPartyByCode(code);
  if (!party) {
    const err = new Error('Party not found');
    err.status = 404;
    throw err;
  }

  const now = Date.now();

  // Prune stale disconnected members (> 20s offline) so ghost slots never block the room
  const beforeLen = party.members.length;
  party.members = party.members.filter(
    (m) => m.isConnected || now - (m.lastSeenAt || 0) <= 20000
  );
  if (party.members.length !== beforeLen && party.members.length > 0 && !party.members.some(m => m.isHost)) {
    party.members[0].isHost = true;
    party.hostUserId = party.members[0].userId;
    party.hostDeviceId = party.members[0].deviceId;
    party.hostDisplayName = party.members[0].displayName;
  }

  // Reclaim slot if same deviceId OR same authenticated userId (prevents duplicate entries on rejoin/refresh)
  const isSpecificUser = userId && userId !== 'user-local-1';
  const existingMember = party.members.find(
    (m) =>
      m.deviceId === deviceId ||
      (isSpecificUser && m.userId === userId) ||
      (displayName && m.displayName === displayName && !m.isConnected)
  );

  if (existingMember) {
    existingMember.deviceId = deviceId;
    existingMember.displayName = displayName;
    if (avatarUrl) existingMember.avatarUrl = avatarUrl;
    existingMember.lastSeenAt = now;
    existingMember.isConnected = true;
    await party.save();

    return {
      code,
      token: existingMember.token,
      you: {
        memberId: existingMember.memberId,
        userId: existingMember.userId,
        deviceId: existingMember.deviceId,
        displayName: existingMember.displayName,
        avatarUrl: existingMember.avatarUrl,
        isHost: existingMember.isHost,
      },
      party: formatPartySnapshot(party),
    };
  }

  // Check max members
  if (party.members.length >= party.maxMembers) {
    const err = new Error('Party is full');
    err.status = 409;
    throw err;
  }

  const memberId = crypto.randomUUID();
  const token = generateToken();

  party.members.push({
    memberId,
    userId,
    deviceId,
    displayName,
    avatarUrl: avatarUrl || null,
    token,
    isHost: false,
    joinedAt: now,
    lastSeenAt: now,
    isConnected: true,
  });

  await party.save();

  return {
    code,
    token,
    you: {
      memberId,
      userId,
      deviceId,
      displayName,
      avatarUrl: avatarUrl || null,
      isHost: false,
    },
    party: formatPartySnapshot(party),
  };
}

// Leave party
async function leaveParty(codeRaw, token) {
  const code = normaliseCode(codeRaw);
  const party = await getPartyByCode(code);
  if (!party) return null;

  const memberIndex = party.members.findIndex(m => m.token === token);
  if (memberIndex === -1) return null;

  const leavingMember = party.members[memberIndex];
  party.members.splice(memberIndex, 1);

  // If host leaves and other members exist, transfer host to next oldest member
  if (leavingMember.isHost && party.members.length > 0) {
    party.members[0].isHost = true;
    party.hostUserId = party.members[0].userId;
    party.hostDeviceId = party.members[0].deviceId;
    party.hostDisplayName = party.members[0].displayName;
  }

  if (party.members.length === 0) {
    memoryParties.delete(code);
    if (isMongoConnected() && party._id) {
      try {
        await Party.deleteOne({ _id: party._id });
      } catch (e) {}
    }
    return { success: true, code, deleted: true, party: null };
  } else {
    await party.save();
    return { success: true, code, deleted: false, party: formatPartySnapshot(party) };
  }
}

// Format party wire snapshot matching BitChord API
function formatPartySnapshot(party) {
  return {
    code: party.code,
    hostUserId: party.hostUserId,
    hostDeviceId: party.hostDeviceId,
    hostDisplayName: party.hostDisplayName,
    hostOnlyControl: party.hostOnlyControl,
    maxMembers: party.maxMembers,
    members: party.members.map(m => ({
      memberId: m.memberId,
      userId: m.userId,
      deviceId: m.deviceId,
      displayName: m.displayName,
      avatarUrl: m.avatarUrl,
      isHost: m.isHost,
      isConnected: m.isConnected,
    })),
    playback: {
      track: party.playback.track,
      isPlaying: party.playback.isPlaying,
      positionMs: getPositionAt(party.playback, Date.now()),
      anchorMs: party.playback.anchorMs,
      seq: party.playback.seq,
      queueIndex: party.playback.queueIndex,
      queueSeq: party.playback.queueSeq,
      queueLength: party.queue.length,
      updatedBy: party.playback.updatedBy,
      updatedAtMs: party.playback.updatedAtMs,
      startedBy: party.playback.startedBy,
      startedByName: party.playback.startedByName,
      autoplayEnabled: party.playback.autoplayEnabled,
    },
    queue: {
      seq: party.playback.queueSeq,
      index: party.playback.queueIndex,
      items: party.queue,
    },
  };
}

// Apply party control action
async function applyControl(party, member, action, payload = {}) {
  const isHost = member.isHost;
  if (party.hostOnlyControl && !isHost) {
    const err = new Error('host_only: Only the host may control playback');
    err.status = 403;
    throw err;
  }

  const pb = party.playback;
  const now = Date.now();

  switch (action) {
    case 'play': {
      const startAt = payload.positionMs !== undefined ? payload.positionMs : getPositionAt(pb, now);
      pb.positionMs = Math.max(0, startAt);
      pb.isPlaying = true;
      pb.anchorMs = now + PLAY_LEAD_MS;
      pb.seq++;
      pb.updatedBy = member.memberId;
      pb.updatedAtMs = now;
      break;
    }
    case 'pause': {
      const pauseAt = payload.positionMs !== undefined ? payload.positionMs : getPositionAt(pb, now);
      pb.positionMs = Math.max(0, pauseAt);
      pb.isPlaying = false;
      pb.anchorMs = now;
      pb.seq++;
      pb.updatedBy = member.memberId;
      pb.updatedAtMs = now;
      break;
    }
    case 'seek': {
      pb.positionMs = Math.max(0, payload.positionMs || 0);
      pb.anchorMs = now + (pb.isPlaying ? PLAY_LEAD_MS : 0);
      pb.seq++;
      pb.updatedBy = member.memberId;
      pb.updatedAtMs = now;
      break;
    }
    case 'setTrack': {
      if (payload.track) {
        pb.track = payload.track;
        pb.positionMs = Math.max(0, payload.positionMs || 0);
        pb.isPlaying = payload.isPlaying !== undefined ? payload.isPlaying : true;
        pb.anchorMs = now + (pb.isPlaying ? PLAY_LEAD_MS : 0);
        pb.startedBy = member.memberId;
        pb.startedByName = member.displayName;
        pb.seq++;
        pb.updatedBy = member.memberId;
        pb.updatedAtMs = now;
      }
      break;
    }
    case 'setQueue': {
      if (Array.isArray(payload.queue)) {
        party.queue = payload.queue;
        pb.queueIndex = payload.queueIndex !== undefined ? payload.queueIndex : 0;
        pb.queueSeq++;
        pb.updatedBy = member.memberId;
        pb.updatedAtMs = now;
      }
      break;
    }
    case 'queueAdd': {
      if (Array.isArray(payload.tracks)) {
        if (payload.playNext) {
          const insertIdx = pb.queueIndex + 1;
          party.queue.splice(insertIdx, 0, ...payload.tracks);
        } else {
          party.queue.push(...payload.tracks);
        }
        // Limit upcoming queue to 50
        if (party.queue.length > 50) {
          party.queue = party.queue.slice(0, 50);
        }
        pb.queueSeq++;
        pb.updatedBy = member.memberId;
        pb.updatedAtMs = now;
      }
      break;
    }
    case 'queueRemove': {
      if (payload.videoId) {
        const idx = party.queue.findIndex(t => t.videoId === payload.videoId);
        if (idx !== -1) {
          party.queue.splice(idx, 1);
          if (pb.queueIndex > idx) pb.queueIndex--;
          pb.queueSeq++;
          pb.updatedBy = member.memberId;
          pb.updatedAtMs = now;
        }
      }
      break;
    }
    case 'queueMove': {
      const { fromIndex, toIndex } = payload;
      if (
        fromIndex >= 0 &&
        fromIndex < party.queue.length &&
        toIndex >= 0 &&
        toIndex < party.queue.length
      ) {
        const [moved] = party.queue.splice(fromIndex, 1);
        party.queue.splice(toIndex, 0, moved);
        pb.queueSeq++;
        pb.updatedBy = member.memberId;
        pb.updatedAtMs = now;
      }
      break;
    }
    case 'next': {
      if (party.queue.length > 0 && pb.queueIndex + 1 < party.queue.length) {
        pb.queueIndex++;
        pb.track = party.queue[pb.queueIndex];
        pb.positionMs = 0;
        pb.anchorMs = now + (pb.isPlaying ? PLAY_LEAD_MS : 0);
        pb.seq++;
        pb.updatedBy = member.memberId;
        pb.updatedAtMs = now;
      }
      break;
    }
    case 'previous': {
      if (party.queue.length > 0 && pb.queueIndex > 0) {
        pb.queueIndex--;
        pb.track = party.queue[pb.queueIndex];
        pb.positionMs = 0;
        pb.anchorMs = now + (pb.isPlaying ? PLAY_LEAD_MS : 0);
        pb.seq++;
        pb.updatedBy = member.memberId;
        pb.updatedAtMs = now;
      }
      break;
    }
    case 'setHostOnlyControl': {
      if (!isHost) {
        const err = new Error('host_only: Only host can set host-only controls');
        err.status = 403;
        throw err;
      }
      party.hostOnlyControl = !!payload.enabled;
      break;
    }
    default:
      break;
  }

  await party.save();
  return party;
}

module.exports = {
  generateCode,
  normaliseCode,
  getPartyByCode,
  getPartyStats,
  createParty,
  joinParty,
  leaveParty,
  formatPartySnapshot,
  getPositionAt,
  applyControl,
};

