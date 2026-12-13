const mongoose = require('mongoose');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/bitchord';

let isConnecting = false;
let retryTimer = null;

// Enable Mongoose command buffering (default) so queries wait safely during connection negotiation
mongoose.set('bufferCommands', true);
mongoose.set('bufferTimeoutMS', 15000);

async function connectDB() {
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (isConnecting) return;

  isConnecting = true;
  try {
    const conn = await mongoose.connect(MONGO_URI, {
      serverSelectionTimeoutMS: 10000, // 10 seconds for cloud Atlas clusters
      socketTimeoutMS: 45000,
    });
    isConnecting = false;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    console.log(`[MongoDB] Connected to database: ${conn.connection.name} (${conn.connection.host})`);
    return conn.connection;
  } catch (err) {
    isConnecting = false;
    console.warn(`[MongoDB] Connection attempt failed (${err.message}). Retrying in 5 seconds...`);
    if (!retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connectDB();
      }, 5000);
    }
  }
}

mongoose.connection.on('disconnected', () => {
  console.warn('[MongoDB] Connection dropped. Scheduling reconnect...');
  if (!retryTimer) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connectDB();
    }, 5000);
  }
});

mongoose.connection.on('error', (err) => {
  console.error('[MongoDB] Connection error:', err.message);
});

function isDbConnected() {
  return mongoose.connection.readyState === 1;
}

module.exports = { connectDB, mongoose, isDbConnected };
