const express = require('express');
const router = express.Router();
const partyController = require('../controllers/partyController');

// GET /api/time - Clock synchronization sample
router.get('/time', partyController.getServerTime);

// POST /api/parties - Create party room
router.post('/parties', partyController.createPartyHandler);

// POST /api/parties/:code/join - Join party room
router.post('/parties/:code/join', partyController.joinPartyHandler);

// GET /api/parties/:code/preview - Preview party without token
router.get('/parties/:code/preview', partyController.previewPartyHandler);

// GET /api/parties/:code - Full snapshot (authenticated)
router.get('/parties/:code', partyController.getPartySnapshotHandler);

// POST /api/parties/:code/control - Apply playback & room controls
router.post('/parties/:code/control', partyController.partyControlHandler);

// POST /api/parties/:code/leave - Leave party room
router.post('/parties/:code/leave', partyController.leavePartyHandler);

// GET /api/stats/live - Live listening stats
router.get('/stats/live', partyController.getLiveStats);

module.exports = router;
