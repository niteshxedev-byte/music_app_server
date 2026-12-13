require('dotenv').config();
const http = require('http');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const { connectDB } = require('./config/db');
const authRoutes = require('./routes/authRoutes');
const authController = require('./controllers/authController');
const musicRoutes = require('./routes/musicRoutes');
const partyRoutes = require('./routes/partyRoutes');
const libraryRoutes = require('./routes/libraryRoutes');
const { initPartyWebSocket } = require('./ws/partySocket');
const { initDeviceWebSocket } = require('./ws/deviceSocket');
const { verifyAppKey } = require('./middleware/authMiddleware');

const app = express();
const PORT = process.env.PORT || 5000;

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes('*')) return true;
  return allowedOrigins.some((pattern) => {
    if (pattern === origin) return true;
    if (pattern.includes('*')) {
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      return new RegExp(`^${escaped}$`).test(origin);
    }
    return false;
  });
}

// CORS configuration - supports web client + React Native mobile apps (no Origin header)
app.use(cors({
  origin: (origin, callback) => {
    return callback(null, isOriginAllowed(origin));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Range', 'x-user-id', 'x-app-key'],
  exposedHeaders: ['Content-Range', 'Content-Length', 'Accept-Ranges'],
}));

app.use(express.json());
app.use('/api', verifyAppKey);

if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// Mount Authentication Routes
app.use('/api/auth', authRoutes);
// Backward compatibility for /api/registerUser
app.post('/api/registerUser', (req, res) => authController.register(req, res));

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'music-express-mongodb-backend',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  });
});

// Mount Resource Routes
app.use('/api/music', musicRoutes);
app.use('/api', partyRoutes);
app.use('/api/library', libraryRoutes);

// Create HTTP server
const server = http.createServer(app);

// Mount Listen Together & Device Handoff WebSocket handlers
initPartyWebSocket(server);
initDeviceWebSocket(server);

// Connect Database & Start Server
async function start() {
  await connectDB();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🎵 BitChord Backend running on http://localhost:${PORT}`);
    console.log(`🔌 WebSockets listening for parties on ws://localhost:${PORT}/ws/parties/:code`);
    console.log(`📡 Full music streaming & search available via Innertube`);
    console.log(`=======================================================`);
  });
}

start();
