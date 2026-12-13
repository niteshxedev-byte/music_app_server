const { WebSocketServer, WebSocket } = require('ws');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../middleware/authMiddleware');
const { redisSet, redisGet } = require('../config/redis.connection');
const { getPositionAt } = require('../utils/timeUtils');
const { PLAY_LEAD_MS } = require('../utils/constants');

// userId -> Map<deviceId, ws>
const userDeviceSockets = new Map();
// userId -> { activeDeviceId: string | null, playback: object }
const userSessionState = new Map();
// userId -> NodeJS.Timeout (grace period before falling back activeDeviceId on disconnect)
const disconnectFallbackTimers = new Map();

function getDeviceList(userId) {
  const devMap = userDeviceSockets.get(userId);
  if (!devMap) return [];
  const list = [];
  for (const [deviceId, client] of devMap.entries()) {
    if (client.readyState === WebSocket.OPEN) {
      list.push({
        deviceId,
        deviceName: client.deviceName || 'Web Player',
        deviceType: client.deviceType || 'web',
        connectedAt: client.connectedAt,
      });
    }
  }
  return list;
}

async function getOrInitUserSession(userId) {
  if (userSessionState.has(userId)) {
    return userSessionState.get(userId);
  }
  const [savedActive, savedPlayback] = await Promise.all([
    redisGet(`user:active_device:${userId}`),
    redisGet(`user:playback:${userId}`),
  ]);
  const state = {
    activeDeviceId: savedActive || null,
    playback: savedPlayback || {
      track: null,
      isPlaying: false,
      positionMs: 0,
      anchorMs: Date.now(),
      seq: 0,
    },
  };
  userSessionState.set(userId, state);
  return state;
}

function persistUserSession(userId, state) {
  redisSet(`user:active_device:${userId}`, state.activeDeviceId || '', 86400).catch(() => {});
  redisSet(`user:playback:${userId}`, state.playback, 86400).catch(() => {});
  redisSet(`user:devices:${userId}`, getDeviceList(userId), 300).catch(() => {});
}

function broadcastToUserDevices(userId, messageObj) {
  const devMap = userDeviceSockets.get(userId);
  if (!devMap) return;
  const payload = JSON.stringify(messageObj);
  for (const client of devMap.values()) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function formatPlaybackSnapshot(pb) {
  return {
    ...pb,
    positionMs: getPositionAt(pb, Date.now()),
  };
}

function initDeviceWebSocket(server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (!url.pathname.startsWith('/ws/devices')) return;

    const token =
      url.searchParams.get('token') ||
      (request.headers.authorization?.startsWith('Bearer ')
        ? request.headers.authorization.slice(7).trim()
        : null);

    if (!token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    let decoded = null;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (err) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!decoded?.id) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const deviceId = (url.searchParams.get('deviceId') || '').trim() || `dev_${Date.now()}`;
    const deviceName = (url.searchParams.get('deviceName') || 'Web Browser').slice(0, 60);
    const deviceType = (url.searchParams.get('deviceType') || 'web').slice(0, 20);

    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.userId = decoded.id;
      ws.deviceId = deviceId;
      ws.deviceName = deviceName;
      ws.deviceType = deviceType;
      ws.connectedAt = Date.now();
      ws.isAlive = true;
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', async (ws) => {
    const { userId, deviceId } = ws;

    if (!userDeviceSockets.has(userId)) {
      userDeviceSockets.set(userId, new Map());
    }
    const devMap = userDeviceSockets.get(userId);

    // Replace stale socket if same deviceId reconnects
    const oldWs = devMap.get(deviceId);
    if (oldWs && oldWs !== ws) {
      try { oldWs.terminate(); } catch {}
    }
    devMap.set(deviceId, ws);

    // Cancel any pending disconnect fallback timer if this device just reconnected
    if (disconnectFallbackTimers.has(userId)) {
      clearTimeout(disconnectFallbackTimers.get(userId));
      disconnectFallbackTimers.delete(userId);
    }

    const session = await getOrInitUserSession(userId);
    // If no active device is online, default to this device
    const activeOnline = session.activeDeviceId && devMap.has(session.activeDeviceId);
    if (!activeOnline) {
      session.activeDeviceId = deviceId;
    }
    persistUserSession(userId, session);

    ws.send(JSON.stringify({
      type: 'welcome',
      deviceId,
      activeDeviceId: session.activeDeviceId,
      devices: getDeviceList(userId),
      playback: formatPlaybackSnapshot(session.playback),
      serverMs: Date.now(),
    }));

    broadcastToUserDevices(userId, {
      type: 'devices',
      devices: getDeviceList(userId),
      activeDeviceId: session.activeDeviceId,
      serverMs: Date.now(),
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', async (raw) => {
      ws.isAlive = true;
      try {
        const msg = JSON.parse(raw.toString());
        const serverMs = Date.now();
        const currentSession = await getOrInitUserSession(userId);

        // Verify this socket is an authorized registered device for userId
        if (devMap.get(deviceId) !== ws) return;

        switch (msg.type) {
          case 'ping': {
            ws.send(JSON.stringify({ type: 'pong', clientMs: msg.clientMs, serverMs }));
            break;
          }

          case 'handoff': {
            const targetDeviceId = msg.targetDeviceId;
            if (!targetDeviceId || !devMap.has(targetDeviceId)) {
              ws.send(JSON.stringify({ type: 'error', message: 'Target device is not online' }));
              return;
            }

            const pb = currentSession.playback;
            const playFlag = msg.play !== undefined ? Boolean(msg.play) : (msg.playback?.isPlaying !== undefined ? Boolean(msg.playback.isPlaying) : pb.isPlaying);
            const incomingTrack = msg.track || msg.playback?.track;
            const incomingPos = msg.positionMs !== undefined ? msg.positionMs : msg.playback?.positionMs;
            const currentPos = incomingPos !== undefined ? Math.max(0, incomingPos) : getPositionAt(pb, serverMs);

            if (incomingTrack) {
              pb.track = incomingTrack;
            }
            pb.positionMs = currentPos;
            pb.isPlaying = playFlag;
            pb.anchorMs = serverMs + (playFlag ? PLAY_LEAD_MS : 0);
            pb.seq = (pb.seq || 0) + 1;

            currentSession.activeDeviceId = targetDeviceId;
            persistUserSession(userId, currentSession);

            // Atomic handoff frame with activeDeviceId + play flag + playback state
            broadcastToUserDevices(userId, {
              type: 'handoff',
              activeDeviceId: targetDeviceId,
              play: playFlag,
              playback: formatPlaybackSnapshot(pb),
              devices: getDeviceList(userId),
              serverMs,
            });
            break;
          }

          case 'control': {
            const pb = currentSession.playback;
            // Only claim activeDeviceId if none has ever been set (never steal from a selected mobile/remote device)
            if (!currentSession.activeDeviceId) {
              currentSession.activeDeviceId = deviceId;
            }

            switch (msg.action) {
              case 'play': {
                pb.positionMs = msg.positionMs !== undefined ? Math.max(0, msg.positionMs) : getPositionAt(pb, serverMs);
                pb.isPlaying = true;
                pb.anchorMs = serverMs + PLAY_LEAD_MS;
                pb.seq = (pb.seq || 0) + 1;
                break;
              }
              case 'pause': {
                pb.positionMs = msg.positionMs !== undefined ? Math.max(0, msg.positionMs) : getPositionAt(pb, serverMs);
                pb.isPlaying = false;
                pb.anchorMs = serverMs;
                pb.seq = (pb.seq || 0) + 1;
                break;
              }
              case 'seek': {
                pb.positionMs = Math.max(0, msg.positionMs || 0);
                pb.anchorMs = serverMs + (pb.isPlaying ? PLAY_LEAD_MS : 0);
                pb.seq = (pb.seq || 0) + 1;
                break;
              }
              case 'setTrack': {
                if (msg.track) {
                  pb.track = msg.track;
                  pb.positionMs = Math.max(0, msg.positionMs || 0);
                  pb.isPlaying = msg.isPlaying !== undefined ? Boolean(msg.isPlaying) : true;
                  pb.anchorMs = serverMs + (pb.isPlaying ? PLAY_LEAD_MS : 0);
                  pb.seq = (pb.seq || 0) + 1;
                }
                break;
              }
              default:
                break;
            }

            persistUserSession(userId, currentSession);

            broadcastToUserDevices(userId, {
              type: 'state',
              activeDeviceId: currentSession.activeDeviceId,
              fromDeviceId: deviceId,
              playback: formatPlaybackSnapshot(pb),
              serverMs,
            });
            break;
          }

          default:
            break;
        }
      } catch (err) {
        console.warn('[DeviceSocket] Message error:', err.message);
      }
    });

    ws.on('close', async () => {
      const map = userDeviceSockets.get(userId);
      if (map && map.get(deviceId) === ws) {
        map.delete(deviceId);
        const session = await getOrInitUserSession(userId);
        // Pause playback if active device drops, and fall back after a 10s grace period if it doesn't reconnect
        if (session.activeDeviceId === deviceId) {
          session.playback.positionMs = getPositionAt(session.playback, Date.now());
          session.playback.isPlaying = false;

          if (disconnectFallbackTimers.has(userId)) {
            clearTimeout(disconnectFallbackTimers.get(userId));
          }
          const timer = setTimeout(async () => {
            disconnectFallbackTimers.delete(userId);
            const curMap = userDeviceSockets.get(userId);
            const curSession = await getOrInitUserSession(userId);
            if (curSession.activeDeviceId === deviceId && (!curMap || !curMap.has(deviceId))) {
              const remaining = getDeviceList(userId);
              curSession.activeDeviceId = remaining.length > 0 ? remaining[0].deviceId : null;
              persistUserSession(userId, curSession);
              if (remaining.length > 0) {
                broadcastToUserDevices(userId, {
                  type: 'devices',
                  devices: remaining,
                  activeDeviceId: curSession.activeDeviceId,
                  playback: formatPlaybackSnapshot(curSession.playback),
                  serverMs: Date.now(),
                });
              }
            }
          }, 10000);
          disconnectFallbackTimers.set(userId, timer);
        }
        persistUserSession(userId, session);

        if (map.size === 0) {
          userDeviceSockets.delete(userId);
        } else {
          broadcastToUserDevices(userId, {
            type: 'devices',
            devices: getDeviceList(userId),
            activeDeviceId: session.activeDeviceId,
            playback: formatPlaybackSnapshot(session.playback),
            serverMs: Date.now(),
          });
        }
      }
    });
  });

  // 45s heartbeat to evict dead connections without dropping backgrounded mobile tabs
  setInterval(() => {
    for (const devMap of userDeviceSockets.values()) {
      for (const client of devMap.values()) {
        if (client.isAlive === false) {
          try { client.terminate(); } catch {}
          continue;
        }
        client.isAlive = false;
        try { client.ping(); } catch {}
      }
    }
  }, 45000);

  console.log('[WebSocket] Device Handoff (Connect) WebSocket ready at /ws/devices');
}

module.exports = { initDeviceWebSocket };
