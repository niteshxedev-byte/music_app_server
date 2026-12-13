const { WebSocketServer, WebSocket } = require('ws');
const Party = require('../models/Party');
const {
  formatPartySnapshot,
  applyControl,
  getPartyByCode,
  leaveParty,
} = require('../services/partyService');
const { normaliseCode } = require('../utils/codeUtils');
const { extractWsToken } = require('../utils/tokenUtils');

// In-memory registry of active WebSocket connections: partyCode -> Set of ws clients
const activeParties = new Map();
// Pending disconnect eviction timers: `${code}:${memberId}` -> Timeout
const disconnectTimers = new Map();
const DISCONNECT_GRACE_MS = 15000;

function initPartyWebSocket(server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (url.pathname.startsWith('/ws/devices')) {
      return; // Handled by deviceSocket
    }
    const match = url.pathname.match(/^\/ws\/parties\/([^/]+)/);

    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const code = normaliseCode(match[1]);
    const token = extractWsToken(request, url);

    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.partyCode = code;
      ws.partyToken = token;
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', async (ws, request) => {
    const code = ws.partyCode;
    const token = ws.partyToken;

    let party = await getPartyByCode(code);
    if (!party) {
      ws.send(JSON.stringify({ type: 'error', error: 'party_not_found', message: 'Party not found' }));
      ws.close(1008, 'Party not found');
      return;
    }

    // Authenticate token against members
    let member = party.members.find(m => m.token === token);
    if (!member && token) {
      member = party.members.find(m => m.memberId === token);
    }
    if (!member && party.members.length > 0) {
      member = party.members.find(m => !m.isConnected) || party.members[party.members.length - 1];
    }

    if (!member) {
      ws.send(JSON.stringify({ type: 'error', error: 'unauthorized', message: 'Invalid member token' }));
      ws.close(1008, 'Unauthorized');
      return;
    }

    ws.memberId = member.memberId;
    ws.displayName = member.displayName;

    // Cancel any pending eviction timer if this member reconnected within grace period
    const timerKey = `${code}:${member.memberId}`;
    if (disconnectTimers.has(timerKey)) {
      clearTimeout(disconnectTimers.get(timerKey));
      disconnectTimers.delete(timerKey);
    }

    // Track active connection
    if (!activeParties.has(code)) {
      activeParties.set(code, new Set());
    }
    activeParties.get(code).add(ws);

    // Mark connected
    member.isConnected = true;
    member.lastSeenAt = Date.now();
    await party.save();

    // 1. Send welcome message
    const snapshot = formatPartySnapshot(party);
    ws.send(JSON.stringify({
      type: 'welcome',
      you: {
        memberId: member.memberId,
        userId: member.userId,
        deviceId: member.deviceId,
        displayName: member.displayName,
        avatarUrl: member.avatarUrl,
        isHost: member.isHost,
      },
      party: snapshot,
      serverMs: Date.now(),
    }));

    // Broadcast members list update to party
    broadcastParty(code, {
      type: 'members',
      members: snapshot.members,
      maxMembers: party.maxMembers,
      serverMs: Date.now(),
    });

    // Handle incoming frames
    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        const serverMs = Date.now();

        switch (msg.type) {
          case 'ping': {
            ws.send(JSON.stringify({
              type: 'pong',
              clientMs: msg.clientMs,
              serverMs,
            }));
            break;
          }
          case 'sync': {
            const currentParty = await getPartyByCode(code);
            if (currentParty) {
              const snap = formatPartySnapshot(currentParty);
              ws.send(JSON.stringify({
                type: 'state',
                playback: snap.playback,
                hostOnlyControl: currentParty.hostOnlyControl,
                party: snap,
                serverMs,
              }));
            }
            break;
          }
          case 'syncQueue': {
            const currentParty = await getPartyByCode(code);
            if (currentParty) {
              const snap = formatPartySnapshot(currentParty);
              ws.send(JSON.stringify({
                type: 'queue',
                queue: snap.queue,
                serverMs,
              }));
            }
            break;
          }
          case 'report': {
            // Devices report their actual playhead position for telemetry
            break;
          }
          case 'control': {
            const currentParty = await getPartyByCode(code);
            if (!currentParty) return;

            const actingMember = currentParty.members.find(m => m.memberId === ws.memberId);
            if (!actingMember) {
              console.warn('[WebSocket] Acting member not found:', ws.memberId);
              return;
            }

            try {
              const updated = await applyControl(currentParty, actingMember, msg.action, msg);
              const snap = formatPartySnapshot(updated);

              // If queue was modified, broadcast queue frame first
              if (msg.action && (msg.action.startsWith('queue') || msg.action === 'setQueue')) {
                broadcastParty(code, {
                  type: 'queue',
                  queue: snap.queue,
                  serverMs,
                });
              }

              // Broadcast updated playback state
              broadcastParty(code, {
                type: 'state',
                playback: snap.playback,
                hostOnlyControl: updated.hostOnlyControl,
                party: snap,
                serverMs,
              });
            } catch (ctrlErr) {
              console.warn('[WebSocket] Control error:', ctrlErr.message);
              ws.send(JSON.stringify({
                type: 'error',
                error: ctrlErr.status === 403 ? 'host_only' : 'control_failed',
                message: ctrlErr.message,
              }));
            }
            break;
          }
          default:
            break;
        }
      } catch (err) {
        console.error('[WebSocket] Message error:', err);
      }
    });

    // Handle disconnect
    ws.on('close', async () => {
      const partySockets = activeParties.get(code);
      if (partySockets) {
        partySockets.delete(ws);
        if (partySockets.size === 0) {
          activeParties.delete(code);
        }
      }

      const currentParty = await getPartyByCode(code);
      if (currentParty) {
        const mem = currentParty.members.find(m => m.memberId === ws.memberId);
        if (mem) {
          // Only mark disconnected if no other active socket exists for this memberId
          const stillActive = Array.from(activeParties.get(code) || []).some(
            (client) => client.memberId === ws.memberId && client.readyState === WebSocket.OPEN
          );
          if (stillActive) return;

          mem.isConnected = false;
          mem.lastSeenAt = Date.now();
          await currentParty.save();
          broadcastParty(code, {
            type: 'members',
            members: formatPartySnapshot(currentParty).members,
            maxMembers: currentParty.maxMembers,
            serverMs: Date.now(),
          });

          // Auto-evict member after 15s grace period if they closed the tab/app without clicking Leave
          const timerKey = `${code}:${ws.memberId}`;
          if (disconnectTimers.has(timerKey)) {
            clearTimeout(disconnectTimers.get(timerKey));
          }
          const memberToken = mem.token;
          const timer = setTimeout(async () => {
            disconnectTimers.delete(timerKey);
            try {
              const latestParty = await getPartyByCode(code);
              const latestMem = latestParty?.members.find(m => m.memberId === ws.memberId);
              if (latestMem && !latestMem.isConnected) {
                const res = await leaveParty(code, memberToken);
                if (res?.party) {
                  broadcastParty(code, {
                    type: 'members',
                    members: res.party.members,
                    maxMembers: res.party.maxMembers,
                    hostUserId: res.party.hostUserId,
                    hostDisplayName: res.party.hostDisplayName,
                    serverMs: Date.now(),
                  });
                }
              }
            } catch (e) {
              // Ignore eviction cleanup errors
            }
          }, DISCONNECT_GRACE_MS);
          disconnectTimers.set(timerKey, timer);
        }
      }
    });
  });

  // Start 5-second state heartbeat ticker (restates state to eliminate drift)
  setInterval(async () => {
    for (const [code, clients] of activeParties.entries()) {
      if (clients.size === 0) continue;
      try {
        const party = await getPartyByCode(code);
        if (party) {
          const snap = formatPartySnapshot(party);
          const payload = JSON.stringify({
            type: 'state',
            playback: snap.playback,
            hostOnlyControl: party.hostOnlyControl,
            serverMs: Date.now(),
          });
          for (const client of clients) {
            if (client.readyState === WebSocket.OPEN) {
              client.send(payload);
            }
          }
        }
      } catch (err) {
        // Ignore heartbeat error
      }
    }
  }, 5000);

  console.log('[WebSocket] Listen Together WebSocket server ready at /ws/parties/:code');
}

function broadcastParty(code, messageObj) {
  const clients = activeParties.get(code);
  if (!clients) return;
  const payload = JSON.stringify(messageObj);
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

module.exports = {
  initPartyWebSocket,
  broadcastParty,
};
